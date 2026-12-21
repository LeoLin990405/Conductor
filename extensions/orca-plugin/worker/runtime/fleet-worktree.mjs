/**
 * Unified Fleet Machine Registry, Safe Remote Execution & Strategy B Parallel Git Worktree Isolator.
 *
 * Consolidates:
 *   1. Fleet Machine Registry & Safe Remote Execution Helpers (`fleet-hosts.mjs`)
 *   2. Strategy B Parallel Git Worktree Isolator & L1×L2 Subagent Budget (`worktree-isolator.mjs`)
 *
 * Security invariants:
 * - Strict allowlist of hosts declared in `~/.conductor/fleet.json` (defaults to `local` only).
 * - Hard block on any host listed in `blockedHosts` across CLI, RPC, persistence, and status probes.
 * - Windows SSH always uses PowerShell `-EncodedCommand` (UTF-16LE base64) to prevent quoting corruption.
 * - POSIX SSH uses strict single-quote escaping (`'...'` -> `'\''`) and `BatchMode=yes`.
 * - Browser automation on `supportsEgo: true` nodes routes through `~/bin/fleet-ego`.
 * - Parallel git worktree merges serialize per-repository via `withRepoMergeLock` to avoid `.git/index.lock` races.
 */

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// ============================================================================
// Section 1: Fleet Machine Registry & Safe Remote Execution Helpers
// ============================================================================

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

// ============================================================================
// Section 2: Strategy B Parallel Git Worktree Isolator & Subagent Budget
// ============================================================================

const DEFAULT_WORKTREES_DIR = path.join(os.homedir(), '.conductor', 'worktrees')
const repoMergeLocks = new Map()

function resolveRepoLockKey(repoPath) {
  if (!repoPath) return ''
  try {
    return fs.realpathSync(repoPath)
  } catch {
    return path.resolve(repoPath)
  }
}

function withRepoMergeLock(repoPath, fn) {
  const key = resolveRepoLockKey(repoPath)
  if (!key) return fn()
  const prev = repoMergeLocks.get(key) || Promise.resolve()
  const run = prev.catch(() => {}).then(() => fn())
  const tail = run.catch(() => {}).finally(() => {
    if (repoMergeLocks.get(key) === tail) repoMergeLocks.delete(key)
  })
  repoMergeLocks.set(key, tail)
  return run
}

function sanitizeToken(raw, maxLen = 32) {
  return String(raw || 'wt').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, maxLen) || 'wt'
}

function isWorkbenchNoise(relPath) {
  const clean = String(relPath || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
  if (!clean) return true
  if (clean === '.orca' || clean.startsWith('.orca/') || clean.includes('/.orca/')) return true
  if (/\.(?:superagent|memhub)$/i.test(clean)) return true
  return false
}

export async function canIsolateParallelWorktree(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { ok: false, reason: 'repo_missing' }
  }
  try {
    const { stdout: topOut } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--show-toplevel'], { timeout: 3000 })
    const topLevel = String(topOut || '').trim()
    if (!topLevel) return { ok: false, reason: 'not_git_repo' }
    const { stdout: headOut } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { timeout: 3000 })
    const headSha = String(headOut || '').trim()
    if (!headSha) return { ok: false, reason: 'no_head_commit' }

    const { stdout: statusOut } = await execFileAsync('git', ['-C', repoPath, 'status', '--porcelain'], { timeout: 3500 })
    const dirtyLines = String(statusOut || '')
      .split(/\r?\n/)
      .filter((l) => l.length >= 4 && !isWorkbenchNoise(l.slice(3).trim()))
    if (dirtyLines.length > 0) {
      return { ok: false, reason: 'dirty_working_tree', dirtyCount: dirtyLines.length }
    }
    return { ok: true, topLevel, headSha }
  } catch (err) {
    return { ok: false, reason: 'git_error', error: String(err?.message || err).slice(0, 160) }
  }
}

export async function createIsolatedWorktree({
  repoPath,
  threadId = 'thread',
  pillKey = 'step',
  baseDir = DEFAULT_WORKTREES_DIR
} = {}) {
  const safeTid = sanitizeToken(threadId, 28)
  const safeKey = sanitizeToken(pillKey, 24)
  const nonce = crypto.randomBytes(2).toString('hex')
  const branchName = `sa-par/${safeTid}/${safeKey}-${nonce}`
  const worktreePath = path.join(baseDir, safeTid, `${safeKey}-${nonce}`)

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 })
  await execFileAsync('git', ['-C', repoPath, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], {
    timeout: 15000
  })
  const { stdout: headOut } = await execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { timeout: 3000 })
  return {
    ok: true,
    repoPath,
    worktreePath,
    branchName,
    baseSha: String(headOut || '').trim()
  }
}

export async function cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch = false } = {}) {
  if (repoPath && worktreePath) {
    try {
      await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath], { timeout: 10000 })
    } catch {
      try {
        fs.rmSync(worktreePath, { recursive: true, force: true })
        await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune'], { timeout: 5000 })
      } catch {
        // best-effort
      }
    }
  }
  if (!keepBranch && repoPath && branchName) {
    try {
      await execFileAsync('git', ['-C', repoPath, 'branch', '-D', branchName], { timeout: 5000 })
    } catch {
      // ignore if already removed
    }
  }
}

export async function mergeAndCleanupIsolatedWorktree({
  repoPath,
  worktreePath,
  branchName,
  baseSha = null,
  commitMessage = 'chore(super-agent): parallel isolated worker changes'
} = {}) {
  try {
    // 1. If worker left uncommitted edits inside the isolated worktree, snapshot-commit them on the temp branch
    const { stdout: wtStatus } = await execFileAsync('git', ['-C', worktreePath, 'status', '--porcelain'], { timeout: 4000 })
    const dirtyFiles = String(wtStatus || '')
      .split(/\r?\n/)
      .filter((l) => l.length >= 4 && !isWorkbenchNoise(l.slice(3).trim()))
    if (dirtyFiles.length > 0) {
      await execFileAsync('git', ['-C', worktreePath, 'add', '-A'], { timeout: 5000 })
      // Unstage any workbench noise (.orca/, *.superagent, *.memhub) that co-exists with real edits
      try {
        const { stdout: stagedOut } = await execFileAsync(
          'git',
          ['-C', worktreePath, 'diff', '--cached', '--name-only', '-z'],
          { timeout: 4000 }
        )
        const noisePaths = String(stagedOut || '')
          .split('\0')
          .filter((p) => p && isWorkbenchNoise(p))
        if (noisePaths.length > 0) {
          await execFileAsync('git', ['-C', worktreePath, 'reset', '-q', 'HEAD', '--', ...noisePaths], { timeout: 5000 })
        }
      } catch {
        // best-effort unstage noise
      }
      const { stdout: remainingStaged } = await execFileAsync(
        'git',
        ['-C', worktreePath, 'diff', '--cached', '--name-only'],
        { timeout: 4000 }
      )
      if (String(remainingStaged || '').trim()) {
        await execFileAsync(
          'git',
          [
            '-C',
            worktreePath,
            '-c',
            'user.name=Conductor Super-Agent',
            '-c',
            'user.email=super-agent@local',
            'commit',
            '-m',
            commitMessage
          ],
          { timeout: 10000 }
        )
      }
    }

    // 2. Check whether the isolated branch actually has new commits vs baseSha
    const { stdout: branchHeadOut } = await execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { timeout: 3000 })
    const branchHead = String(branchHeadOut || '').trim()
    if (baseSha && branchHead === baseSha) {
      await withRepoMergeLock(repoPath, () =>
        cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch: false })
      )
      return { ok: true, merged: false, noChanges: true, changedFiles: [] }
    }

    // Collect changed files on the isolated branch before merging
    let changedFiles = []
    if (baseSha) {
      try {
        const { stdout: diffOut } = await execFileAsync(
          'git',
          ['-C', worktreePath, 'diff', '--name-status', `${baseSha}..${branchHead}`],
          { timeout: 4000 }
        )
        changedFiles = String(diffOut || '')
          .split(/\r?\n/)
          .map((l) => l.trim().split('\t'))
          .filter((p) => p.length >= 2 && !isWorkbenchNoise(p.at(-1)))
          .map((p) => ({ status: (p[0] || 'M').slice(0, 2).trim() || 'M', path: p.at(-1).trim() }))
      } catch {
        changedFiles = []
      }
    }

    // 3. Serialize merge + cleanup per repository so concurrent batches never race on .git/index.lock
    return await withRepoMergeLock(repoPath, async () => {
      try {
        await execFileAsync(
          'git',
          [
            '-C',
            repoPath,
            '-c',
            'user.name=Conductor Super-Agent',
            '-c',
            'user.email=super-agent@local',
            'merge',
            '--no-ff',
            '--no-edit',
            branchName
          ],
          { timeout: 15000 }
        )
      } catch (mergeErr) {
        let hasMergeHead = false
        try {
          await execFileAsync('git', ['-C', repoPath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeout: 3000 })
          hasMergeHead = true
        } catch {
          hasMergeHead = false
        }
        if (hasMergeHead) {
          try {
            await execFileAsync('git', ['-C', repoPath, 'merge', '--abort'], { timeout: 5000 })
          } catch {
            // ignore
          }
        }
        // Keep the temp branch intact for inspection, and remove the clean worktree dir so mounts never leak
        await cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch: true })
        if (hasMergeHead) {
          return {
            ok: false,
            merged: false,
            conflict: true,
            branchName,
            worktreePath,
            changedFiles,
            error: `并行分支 ${branchName} 合并冲突，已自动中止合并并保留该分支供人工确认（主工作区未被污染）。`
          }
        }
        const detail = String(mergeErr?.stderr || mergeErr?.message || mergeErr).replace(/\s+/g, ' ').trim().slice(0, 200)
        return {
          ok: false,
          merged: false,
          conflict: false,
          branchName,
          worktreePath,
          changedFiles,
          error: `并行分支 ${branchName} 合并失败（已保留该分支，未污染主工作区）：${detail}`
        }
      }

      await cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch: false })
      return { ok: true, merged: true, noChanges: false, changedFiles }
    })
  } catch (err) {
    return {
      ok: false,
      merged: false,
      conflict: false,
      branchName,
      worktreePath,
      changedFiles: [],
      error: String(err?.message || err).slice(0, 240)
    }
  }
}

function parseFiniteIntParam(raw, fallback, minVal = 0) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback
  if (typeof raw === 'string' && raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(minVal, Math.floor(n))
}

/**
 * Compute bounded 2-level L1 × L2 subagent fan-out budget.
 *
 * Allows multiple parallel L1 Agents (e.g. 3–6 parallel workers) to EACH spawn
 * multiple parallel L2 Sub-Agents while strictly enforcing the invariant:
 *   0 <= maxSubagents <= Math.min(maxPerAgent, Math.floor(maxTotalFanOut / M))
 * so `M * maxSubagents <= maxTotalFanOut` ALWAYS holds across every branch.
 */
export function computeSubagentBudget({
  parallelL1Count = 1,
  effort = 'medium',
  scopeSize = 'medium',
  isolated = false,
  requestedSubagents = 'auto',
  maxPerAgent = 6,
  maxTotalFanOut = 18
} = {}) {
  const eff = String(effort || 'medium').trim().toLowerCase()
  const scope = String(scopeSize || 'medium').trim().toLowerCase()
  const m = parseFiniteIntParam(parallelL1Count, 1, 1)
  const perAgentCap = parseFiniteIntParam(maxPerAgent, 6, 0)
  const totalFanOutCap = parseFiniteIntParam(maxTotalFanOut, 18, 0)
  const iso = Boolean(isolated)

  const effectivePerAgentCap = Math.max(0, Math.min(perAgentCap, Math.floor(totalFanOutCap / m)))

  const rawReq = requestedSubagents === null || requestedSubagents === undefined ? 'auto' : requestedSubagents
  const reqStr = typeof rawReq === 'string' ? rawReq.trim().toLowerCase() : ''
  const isExplicitNumeric =
    (typeof rawReq === 'number' && Number.isFinite(rawReq)) ||
    (typeof rawReq === 'string' && /^-?\d+$/.test(reqStr))

  let desired = 0
  if (isExplicitNumeric) {
    desired = Math.max(0, Math.floor(Number(rawReq)))
  } else if (reqStr === 'max') {
    desired = eff === 'low' ? 0 : effectivePerAgentCap
  } else {
    // 'auto' (default)
    if (eff === 'low' || scope === 'small') {
      desired = 0
    } else if (m === 1) {
      desired = eff === 'max' ? 4 : 3
    } else if (m === 2) {
      desired = eff === 'max' ? 3 : 2
    } else if (m <= 6) {
      desired = 3
    } else {
      desired = 1
    }
  }

  const maxSubagents = Math.max(0, Math.min(desired, effectivePerAgentCap))
  const effectiveTotalCeiling = m * maxSubagents
  if (maxSubagents <= 0) {
    return {
      maxSubagents: 0,
      parallelL1Count: m,
      effectiveTotalCeiling: 0,
      isolated: iso,
      note: ''
    }
  }

  const scopeHint = iso
    ? 'You are running inside an isolated git worktree; keep all subagent file edits strictly disjoint by file.'
    : 'Keep all subagent file edits strictly disjoint by file (prefer parallel read/analysis, verification, or non-overlapping file slices).'
  return {
    maxSubagents,
    parallelL1Count: m,
    effectiveTotalCeiling,
    isolated: iso,
    note: `[Parallel Subagent Budget: up to ${maxSubagents} parallel internal subagent(s) authorized for this L1 agent (${m} L1 × ${maxSubagents} L2 = ${effectiveTotalCeiling} fan-out ceiling). Actively spawn up to ${maxSubagents} parallel subagents for independent read/analysis/disjoint-file slices; ${scopeHint} Synthesize all subagent results before replying.]`
  }
}
