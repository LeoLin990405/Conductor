/**
 * @deprecated Superseded by HomeLab OS v3.0.0 MCP (`local.conductor` v18–v19,
 * `extensions/orca-plugin/worker/runtime/homelab-os-client.mjs` and `homelab-compute-offload.mjs`).
 * Retained temporarily for compatibility; scheduled for retirement once toolkit consolidation completes.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const execFileAsync = promisify(execFile)

const DEFAULT_PATH = `${path.join(os.homedir(), 'bin')}:${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`

export const DEFAULT_FLEET_CONFIG_PATH = path.join(os.homedir(), '.conductor', 'fleet.json')

function detectLocalOs() {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

export function loadBrowserFleetConfig({ configPath } = {}) {
  const targetPath = configPath
    ? path.resolve(String(configPath))
    : process.env.CONDUCTOR_FLEET_CONFIG
      ? path.resolve(String(process.env.CONDUCTOR_FLEET_CONFIG))
      : DEFAULT_FLEET_CONFIG_PATH

  let parsed = null
  try {
    if (fs.existsSync(targetPath)) {
      parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'))
    }
  } catch {
    parsed = null
  }

  const blockedSet = new Set(
    (Array.isArray(parsed?.blockedHosts) ? parsed.blockedHosts : [])
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean)
  )

  const nodes = []
  const seen = new Set()
  for (const h of Array.isArray(parsed?.hosts) ? parsed.hosts : []) {
    if (!h || typeof h !== 'object' || !h.supportsEgo) continue
    const name = String(h.id || h.name || '').trim().toLowerCase()
    if (!name || blockedSet.has(name) || seen.has(name)) continue
    seen.add(name)
    nodes.push({
      name,
      label: String(h.label || name),
      os: String(h.os || detectLocalOs()).toLowerCase(),
      role: String(h.role || ''),
      crossdeskId: h.crossdeskId && h.crossdeskId !== 'local' ? String(h.crossdeskId) : null,
      supportsEgo: true
    })
  }

  if (nodes.length === 0) {
    const localId = String(parsed?.localHostId || 'local').trim().toLowerCase() || 'local'
    nodes.push({
      name: localId,
      label: '本机',
      os: detectLocalOs(),
      role: '日常交互 / 前端本机验收',
      crossdeskId: null,
      supportsEgo: true
    })
  }

  return {
    nodes,
    blockedHosts: [...blockedSet],
    blockedSet,
    allowedSet: new Set(nodes.map((n) => n.name))
  }
}

export function getBrowserFleetNodes(opts) {
  return loadBrowserFleetConfig(opts).nodes
}

export const BROWSER_FLEET_NODES = getBrowserFleetNodes()

/**
 * Validate browser fleet node selector against configured `~/.conductor/fleet.json` Ego-lite allowlist.
 * Explicitly blocks any host listed in `blockedHosts`.
 */
export function validateBrowserNode(node, opts) {
  const cfg = loadBrowserFleetConfig(opts)
  const clean = String(node || '').trim().toLowerCase()
  if (!clean) throw new Error('节点名不能为空')
  if (cfg.blockedSet.has(clean)) {
    throw new Error(`安全红线：禁止连接已隔离主机 ${clean}`)
  }
  if (!cfg.allowedSet.has(clean)) {
    const allowed = cfg.nodes.map((n) => n.name).join(' / ')
    throw new Error(`不支持的浏览器节点: ${clean}（仅允许 ${allowed}）`)
  }
  return clean
}

export function classifyHostRow(row, opts) {
  const cfg = loadBrowserFleetConfig(opts)
  const meta = cfg.nodes.find((n) => n.name === String(row?.name || '').toLowerCase()) || null
  const egoRaw = String(row?.ego || '').trim()
  const cdRaw = String(row?.crossdesk || '').trim()
  const sshRaw = String(row?.ssh || '').trim()
  const locked = /locked/i.test(egoRaw) || /locked/i.test(cdRaw)
  const egoReady = /\brun\/cli\b/i.test(egoRaw) && !locked
  const crossdeskUp = /\bup\b/i.test(cdRaw)
  const crossdeskDirect = /52888=open/i.test(cdRaw)
  const crossdeskLabel = crossdeskUp
    ? crossdeskDirect
      ? 'CrossDesk 局域网直连'
      : 'CrossDesk 在线 (P2P)'
    : cdRaw && cdRaw !== 'N/A'
      ? `CrossDesk ${cdRaw}`
      : 'CrossDesk 未检测'
  const sshOk = sshRaw === 'local' || /^ok\b/i.test(sshRaw)
  const ok = meta?.supportsEgo
    ? sshOk && egoReady && crossdeskUp && !locked
    : Boolean(row?.ok)

  return {
    name: String(row?.name || ''),
    label: meta?.label || String(row?.name || ''),
    os: String(row?.os || meta?.os || 'unknown'),
    role: meta?.role || (row?.os === 'router' ? '软路由（仅 Tailscale SSH）' : '后端/存储节点（无 Ego-lite）'),
    crossdeskId: meta?.crossdeskId || null,
    supportsEgo: Boolean(meta?.supportsEgo),
    ssh: sshRaw || 'unknown',
    sshOk,
    ms: typeof row?.ms === 'number' ? row.ms : null,
    crossdesk: cdRaw || 'N/A',
    crossdeskUp,
    crossdeskDirect,
    crossdeskLabel,
    ego: egoRaw || 'N/A',
    egoReady,
    locked,
    ok
  }
}

/**
 * Query ~/bin/homelab-status --json (defaults to configured Ego-lite browser fleet nodes,
 * or full fleet when scope === 'all'; strictly excludes `blockedHosts`).
 */
export async function probeHomelabFleet({
  scope = 'browser',
  binPath = path.join(os.homedir(), 'bin', 'homelab-status'),
  execRunner = execFileAsync,
  timeoutMs = 18_000,
  configPath
} = {}) {
  if (!execRunner) throw new Error('execRunner unavailable')
  const cfg = loadBrowserFleetConfig({ configPath })
  if (execRunner === execFileAsync && !fs.existsSync(binPath)) {
    return {
      ok: false,
      error: `未找到巡检脚本 ${binPath}`,
      scope,
      blockedHosts: cfg.blockedHosts,
      elapsedSec: null,
      checkedAt: Date.now(),
      hosts: cfg.nodes.map((n) =>
        classifyHostRow({ name: n.name, os: n.os, ssh: 'missing', crossdesk: 'N/A', ego: 'N/A', ok: false }, { configPath })
      )
    }
  }

  const args = ['--json']
  if (scope !== 'all') {
    args.push('--only', cfg.nodes.map((n) => n.name).join(','))
  }

  try {
    const { stdout } = await execRunner(binPath, args, {
      env: { ...process.env, PATH: DEFAULT_PATH },
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(String(stdout || '{}'))
    const rawHosts = Array.isArray(parsed?.hosts) ? parsed.hosts : []
    // Hard safety filter: never surface or target blocked hosts
    const safeHosts = rawHosts
      .filter((h) => !cfg.blockedSet.has(String(h?.name || '').toLowerCase()))
      .map((h) => classifyHostRow(h, { configPath }))
    return {
      ok: true,
      scope,
      blockedHosts: cfg.blockedHosts,
      elapsedSec: typeof parsed?.elapsed_s === 'number' ? parsed.elapsed_s : null,
      checkedAt: Date.now(),
      hosts: safeHosts
    }
  } catch (err) {
    return {
      ok: false,
      scope,
      blockedHosts: cfg.blockedHosts,
      error: String(err?.stderr || err?.message || err).trim().slice(0, 260),
      elapsedSec: null,
      checkedAt: Date.now(),
      hosts: []
    }
  }
}

/**
 * Run `~/bin/fleet-ego check <node>` to verify end-to-end Ego-lite browser readiness on an allowlisted node.
 */
export async function checkFleetEgoNode(
  node,
  {
    binPath = path.join(os.homedir(), 'bin', 'fleet-ego'),
    execRunner = execFileAsync,
    timeoutMs = 20_000,
    configPath
  } = {}
) {
  let cleanNode
  try {
    cleanNode = validateBrowserNode(node, { configPath })
  } catch (err) {
    return { ok: false, node: String(node || ''), locked: false, error: err.message, output: '' }
  }

  if (execRunner === execFileAsync && !fs.existsSync(binPath)) {
    return { ok: false, node: cleanNode, locked: false, error: `未找到 ${binPath}`, output: '' }
  }

  try {
    const { stdout, stderr } = await execRunner(binPath, ['check', cleanNode], {
      env: { ...process.env, PATH: DEFAULT_PATH },
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024
    })
    const combined = `${stdout || ''}\n${stderr || ''}`.trim()
    const locked = /\bLOCKED\b/i.test(combined)
    return {
      ok: !locked,
      node: cleanNode,
      locked,
      output: combined.slice(0, 600),
      error: locked ? `${cleanNode} 当前处于 Windows 锁屏状态，请先通过 CrossDesk 解锁` : null,
      checkedAt: Date.now()
    }
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`.trim()
    const locked = /\bLOCKED\b/i.test(combined)
    return {
      ok: false,
      node: cleanNode,
      locked,
      output: combined.slice(0, 600),
      error: locked
        ? `${cleanNode} 处于锁屏态（LOCKED），请先用 CrossDesk 解锁`
        : combined.slice(0, 220) || 'Ego-lite 探测失败',
      checkedAt: Date.now()
    }
  }
}
