/**
 * process-watchdog.mjs — Freehand Role-Adaptive Timeout Policy, OS Process-Group
 * Liveness Probing, and Subprocess Watchdog Runner (`runFreehandBash`).
 */

import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { extractProgressTail, getLocalHostId, stripAnsi } from '../runtime/index.mjs'
import { sanitizeFreehandShellCommand } from './dispatcher-ops.mjs'
import { MAX_ADAPTIVE_TIMEOUT_SEC, parseSaWorkerMetadata } from './freehand-protocol.mjs'
import { CODEXBAR_SNAPSHOT_PATH, ROUTING_POLICY_PATH } from './super-agent.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const PLUGIN_BIN_DIR = path.resolve(__dirname, '..', '..', 'bin')

const DEFAULT_SHELL_PATH = `${PLUGIN_BIN_DIR}:/opt/homebrew/bin:/usr/local/bin:${path.join(os.homedir(), '.local', 'bin')}:${path.join(os.homedir(), 'bin')}:/usr/bin:/bin:${process.env.PATH || ''}`
const MAX_INLINE_OUTPUT_CHARS = 7000
const ARCHIVE_LOG_THRESHOLD_CHARS = 2000

/**
 * Role-adaptive timeout policy:
 * replaces rigid wall-clock killing with an activity watchdog (`idleSec`) + safety ceiling (`maxSec`).
 */
export function resolveAdaptiveTimeoutPolicy(command = '', explicitTimeoutSec = null, { roleHint = '' } = {}) {
  const cmd = String(command || '').trim()
  const isFleet = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-fleet(?:\s|$)/.test(cmd)
  const isWorker = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-worker(?:\s|$)/.test(cmd)
  const roleMatch = cmd.match(/--role\s+([a-zA-Z0-9_-]+)/)
  const role = String(roleHint || (roleMatch ? roleMatch[1] : '')).trim().toLowerCase()

  let defaultIdleSec = 90
  let defaultMaxSec = 300
  if (isFleet) {
    defaultIdleSec = 180
    defaultMaxSec = 1800
  } else if (isWorker || role) {
    if (role === 'research' || role === 'review') {
      defaultIdleSec = 300
      defaultMaxSec = 1800
    } else {
      defaultIdleSec = 420
      defaultMaxSec = 3600
    }
  }

  const rawExp =
    explicitTimeoutSec === null || explicitTimeoutSec === undefined || explicitTimeoutSec === '' || explicitTimeoutSec === 'auto'
      ? null
      : Number(explicitTimeoutSec)

  if (rawExp === null || !Number.isFinite(rawExp)) {
    return { idleSec: defaultIdleSec, maxSec: defaultMaxSec, mode: 'adaptive', role: role || (isFleet ? 'fleet' : isWorker ? 'worker' : 'shell') }
  }
  if (rawExp === 0) {
    return { idleSec: defaultIdleSec, maxSec: MAX_ADAPTIVE_TIMEOUT_SEC, mode: 'watchdog-only', role: role || (isFleet ? 'fleet' : isWorker ? 'worker' : 'shell') }
  }
  const clampedMax = Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(rawExp)))
  let effectiveMax = clampedMax
  if (isWorker && clampedMax > 120) {
    if ((role === 'implement' || role === 'architect' || role === 'debug') && clampedMax < 1800) {
      effectiveMax = 1800
    } else if ((role === 'research' || role === 'review') && clampedMax < 900) {
      effectiveMax = 900
    }
  }
  const effectiveIdle = Math.min(defaultIdleSec, effectiveMax)
  return {
    idleSec: effectiveIdle,
    maxSec: effectiveMax,
    mode: 'explicit',
    role: role || (isFleet ? 'fleet' : isWorker ? 'worker' : 'shell')
  }
}

function parsePsCpuTimeSec(raw) {
  const s = String(raw || '').trim()
  if (!s) return 0
  let days = 0
  let rest = s
  const dashIdx = rest.indexOf('-')
  if (dashIdx > 0) {
    days = Number(rest.slice(0, dashIdx)) || 0
    rest = rest.slice(dashIdx + 1)
  }
  const parts = rest.split(':').map((p) => Number(p) || 0)
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1]
  return parts[0] || 0
}

/**
 * Lightweight OS liveness probe for a worker process tree (macOS/Linux):
 * walks the full descendant tree via BFS (`ppid` + `pgid`) and checks ONLY this job's
 * own `outputFilePath` and `cwd/.git` metadata.
 */
export async function probeProcessGroupActivity(rootPid, { scratchDir = '', outputFilePath = '', cwd = '' } = {}) {
  void scratchDir
  let cpuSec = 0
  let procCount = 0
  let totalProcCount = 0
  if (rootPid && process.platform !== 'win32') {
    try {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,pgid=,time=,command='], { timeout: 2000 })
      const target = String(rootPid)
      const procs = []
      const childrenByPpid = new Map()
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/)
        if (!m) continue
        const entry = { pid: m[1], ppid: m[2], pgid: m[3], timeStr: m[4], cmdStr: m[5] }
        procs.push(entry)
        if (!childrenByPpid.has(entry.ppid)) childrenByPpid.set(entry.ppid, [])
        childrenByPpid.get(entry.ppid).push(entry)
      }
      const seenPids = new Set()
      const queue = []
      for (const p of procs) {
        if (p.pid === target || p.pgid === target) {
          if (!seenPids.has(p.pid)) {
            seenPids.add(p.pid)
            queue.push(p)
          }
        }
      }
      while (queue.length > 0) {
        const cur = queue.shift()
        for (const ch of childrenByPpid.get(cur.pid) || []) {
          if (!seenPids.has(ch.pid)) {
            seenPids.add(ch.pid)
            queue.push(ch)
          }
        }
      }
      const mcpHelperRe = /(?:zcode-mcp|mcp-server|node-repl-mcp|@modelcontextprotocol|\/mcp\/|--mcp-config\b|\bmcp-[a-z0-9_-]+)/i
      const wrapperShellRe = /^(?:\/bin\/sh\s+-c\s+|node\s+.*\/bin\/sa-worker\b)/
      for (const p of procs) {
        if (!seenPids.has(p.pid)) continue
        totalProcCount += 1
        cpuSec += parsePsCpuTimeSec(p.timeStr)
        if (!mcpHelperRe.test(p.cmdStr) && !wrapperShellRe.test(p.cmdStr)) {
          procCount += 1
        }
      }
      if (procCount === 0 && totalProcCount > 0) procCount = 1
    } catch {
      // fail-open
    }
  }
  let latestMtimeMs = 0
  const statSafe = (p) => {
    if (!p) return
    try {
      const st = fs.statSync(p)
      latestMtimeMs = Math.max(latestMtimeMs, Number(st.mtimeMs || 0))
    } catch {
      // ignore missing file
    }
  }
  if (outputFilePath) statSafe(outputFilePath)
  if (cwd) {
    statSafe(path.join(cwd, '.git', 'index'))
    statSafe(path.join(cwd, '.git', 'HEAD'))
  }
  return { cpuSec, procCount, latestMtimeMs }
}

/**
 * Execute a single Freehand bash command with activity-based idle watchdog, role-adaptive
 * safety ceiling, live dynamic timeout extension, process-group termination on abort/timeout,
 * and scratch log archival for oversized outputs.
 */
export function runFreehandBash({
  command,
  cwd,
  timeoutSec = null,
  idleTimeoutMs = null,
  maxTimeoutMs = null,
  watchdogIntervalMs = 20_000,
  stepIndex = 1,
  turnTag = '',
  memoryFile = '',
  scratchDir = '',
  rosterFile = '',
  recalledMemoriesFile = '',
  blackboardBriefFile = '',
  parallelL1Count = null,
  memfwVaultRoot = '',
  excludeVendors = [],
  disabledVendors = [],
  targetHost = null,
  signal = null,
  onProgress = null,
  onMetaFile = null,
  registerExtender = null,
  activityProbeImpl = probeProcessGroupActivity,
  spawnImpl = spawn
} = {}) {
  const effectiveCommand = sanitizeFreehandShellCommand(command)
  const workDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir()
  const policy = resolveAdaptiveTimeoutPolicy(effectiveCommand, timeoutSec)
  const effectiveIdleMs = idleTimeoutMs !== null && idleTimeoutMs !== undefined ? Math.max(0, Number(idleTimeoutMs)) : policy.idleSec * 1000
  let effectiveMaxMs = maxTimeoutMs !== null && maxTimeoutMs !== undefined ? Math.max(0, Number(maxTimeoutMs)) : policy.maxSec * 1000

  return new Promise((resolve) => {
    const startedAt = Date.now()
    let lastActivityAt = startedAt
    let deadlineAt = effectiveMaxMs > 0 ? startedAt + effectiveMaxMs : 0
    let stdoutBuf = ''
    let stderrBuf = ''
    let metaBuf = ''
    let lastMetaSize = 0
    let settled = false
    let killedByAbort = false
    let killedByTimeout = false
    let killedByIdle = false
    let lastEmitAt = 0
    let lastCpuSec = -1
    let lastScratchMtime = 0
    let probeInFlight = false

    let metaFile = ''
    try {
      const metaBase = scratchDir || os.tmpdir()
      fs.mkdirSync(metaBase, { recursive: true, mode: 0o700 })
      metaFile = path.join(metaBase, `.sa-meta-${stepIndex}-${crypto.randomBytes(3).toString('hex')}.log`)
    } catch {
      metaFile = ''
    }

    const readMetaFileIfGrown = () => {
      if (!metaFile) return false
      try {
        const st = fs.statSync(metaFile)
        if (!st || st.size <= lastMetaSize) return false
        lastMetaSize = st.size
        metaBuf = fs.readFileSync(metaFile, 'utf8')
        if (metaBuf.length > 131072) metaBuf = metaBuf.slice(-131072)
        lastActivityAt = Date.now()
        return true
      } catch {
        return false
      }
    }

    const normalizedExcludeEnv = Array.from(
      new Set(
        (Array.isArray(excludeVendors) ? excludeVendors : [])
          .flatMap((v) => String(v || '').split(/[,;\s]+/))
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean)
      )
    )
    const normalizedDisabledEnv = Array.from(
      new Set(
        (Array.isArray(disabledVendors) ? disabledVendors : [])
          .flatMap((v) => String(v || '').split(/[,;\s]+/))
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean)
      )
    )

    const childEnv = {
      ...process.env,
      PATH: DEFAULT_SHELL_PATH,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      SA_WORKTREE_PATH: workDir,
      SA_MEMORY_FILE: memoryFile,
      SA_SCRATCH_DIR: scratchDir,
      SA_ROSTER_JSON: rosterFile,
      ...(metaFile ? { SA_WORKER_META_FILE: metaFile } : {}),
      ...(recalledMemoriesFile ? { SA_RECALLED_MEMORIES_FILE: recalledMemoriesFile } : {}),
      ...(blackboardBriefFile ? { SA_BLACKBOARD_BRIEF_FILE: blackboardBriefFile } : {}),
      ...(Number.isFinite(Number(parallelL1Count)) && Number(parallelL1Count) > 1
        ? { SA_PARALLEL_L1_COUNT: String(Math.floor(Number(parallelL1Count))) }
        : {}),
      ...(memfwVaultRoot ? { SA_MEMFW_VAULT: memfwVaultRoot } : {}),
      ...(normalizedExcludeEnv.length > 0 ? { SA_EXCLUDE_VENDORS: normalizedExcludeEnv.join(',') } : {}),
      ...(normalizedDisabledEnv.length > 0 ? { SA_DISABLED_VENDORS: normalizedDisabledEnv.join(',') } : {}),
      SA_TARGET_HOST: String(targetHost || getLocalHostId()),
      SA_CODEXBAR_SNAPSHOT: CODEXBAR_SNAPSHOT_PATH,
      SA_ROUTING_POLICY: ROUTING_POLICY_PATH
    }

    let child
    try {
      child = spawnImpl('/bin/sh', ['-c', effectiveCommand], {
        cwd: workDir,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      return resolve({
        ok: false,
        exitCode: -1,
        output: '',
        error: String(err?.message || err),
        elapsedMs: Date.now() - startedAt
      })
    }

    function terminateTree() {
      const pid = child.pid
      try {
        if (pid && process.platform !== 'win32') process.kill(-pid, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {
        try { child.kill('SIGTERM') } catch {}
      }
      const hard = setTimeout(() => {
        try {
          if (pid && process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          try { child.kill('SIGKILL') } catch {}
        }
      }, 3000)
      hard.unref?.()
    }

    const onAbort = () => {
      killedByAbort = true
      terminateTree()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const selectWorkerMetaSource = () => {
      if (!stderrBuf) return metaBuf || ''
      if (!metaBuf) return stderrBuf
      const countLines = (s) => (String(s).match(/\[sa-worker\]/g) || []).length
      const primary = countLines(metaBuf) >= countLines(stderrBuf) ? metaBuf : stderrBuf
      const cliInitLines = String(stderrBuf)
        .split(/\r?\n/)
        .filter((l) => /模型已就绪:/.test(l))
      return cliInitLines.length > 0 ? `${primary}\n${cliInitLines.join('\n')}` : primary
    }

    let lastMetaSig = ''
    let lastProcCount = 1
    const emitProgress = (force = false) => {
      if (typeof onProgress !== 'function') return
      readMetaFileIfGrown()
      const metaSource = selectWorkerMetaSource()
      const workerMeta = parseSaWorkerMetadata(metaSource)
      const metaSig = workerMeta ? `${workerMeta.agentId || ''}|${workerMeta.modelUsed || ''}|${workerMeta.failoverNote || ''}` : ''
      const metaChanged = Boolean(metaSig && metaSig !== lastMetaSig)
      if (metaChanged) lastMetaSig = metaSig
      const now = Date.now()
      if (!force && !metaChanged && now - lastEmitAt < 650) return
      lastEmitAt = now
      const idleMs = Math.max(0, now - lastActivityAt)
      try {
        const rawLive = stdoutBuf || stderrBuf || metaBuf
        const tail = extractProgressTail(rawLive, 4, 320).replace(/^\[sa-worker:progress\]\s*/gm, '')
        onProgress({
          tail,
          elapsedMs: now - startedAt,
          idleMs,
          activityState: idleMs >= 90_000 ? 'quiet' : 'active',
          maxSec: deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : 0,
          idleSec: Math.round(effectiveIdleMs / 1000),
          procCount: lastProcCount,
          cpuSec: lastCpuSec >= 0 ? Number(lastCpuSec.toFixed(2)) : 0,
          workerMeta,
          metaLogPath: metaFile || null
        })
      } catch {
        // ignore
      }
    }

    if (metaFile) {
      if (typeof onMetaFile === 'function') {
        try { onMetaFile(metaFile) } catch {}
      }
      emitProgress(true)
    }

    const metaPollTimer = metaFile
      ? setInterval(() => {
          if (settled) return
          if (readMetaFileIfGrown()) emitProgress(true)
        }, 1500)
      : null
    metaPollTimer?.unref?.()

    if (typeof registerExtender === 'function') {
      registerExtender({
        extend: (extraSec = 900) => {
          if (settled) return { ok: false, error: '当前步骤已结束' }
          const addSec = Math.max(60, Math.min(3600, Math.round(Number(extraSec) || 900)))
          const now = Date.now()
          if (deadlineAt > 0) {
            deadlineAt = Math.max(deadlineAt, now) + addSec * 1000
            effectiveMaxMs = deadlineAt - startedAt
          }
          lastActivityAt = now
          emitProgress(true)
          return {
            ok: true,
            addedSec: addSec,
            maxSec: deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : 0,
            remainingSec: deadlineAt > 0 ? Math.max(0, Math.round((deadlineAt - now) / 1000)) : 0
          }
        }
      })
    }

    const tickMs = Math.max(50, Math.min(30_000, Number(watchdogIntervalMs) || 20_000))
    const watchdogTimer = setInterval(async () => {
      if (settled) return
      const now = Date.now()

      if (deadlineAt > 0 && now >= deadlineAt) {
        killedByTimeout = true
        terminateTree()
        return
      }

      if (!probeInFlight && typeof activityProbeImpl === 'function') {
        probeInFlight = true
        try {
          const outMatch = String(effectiveCommand || '').match(/--output-file\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
          const rawOutPath = (outMatch?.[1] || outMatch?.[2] || outMatch?.[3] || '').trim()
          const jobOutputFilePath = rawOutPath
            ? rawOutPath.replace(/\$(?:SA_SCRATCH_DIR|\{SA_SCRATCH_DIR\})/g, scratchDir || '')
            : ''
          const probe = await activityProbeImpl(child.pid, {
            scratchDir,
            outputFilePath: jobOutputFilePath,
            cwd: workDir
          })
          if (probe && !settled) {
            if (typeof probe.procCount === 'number' && probe.procCount > 0) {
              lastProcCount = probe.procCount
            }
            const prevCpuSec = lastCpuSec
            const cpuMoved = prevCpuSec >= 0 && typeof probe.cpuSec === 'number' && Math.abs(probe.cpuSec - prevCpuSec) > 0.05
            const mtimeMoved = lastScratchMtime > 0 && typeof probe.latestMtimeMs === 'number' && probe.latestMtimeMs > lastScratchMtime
            if (typeof probe.cpuSec === 'number') lastCpuSec = probe.cpuSec
            if (typeof probe.latestMtimeMs === 'number') lastScratchMtime = Math.max(lastScratchMtime, probe.latestMtimeMs)
            if (cpuMoved || mtimeMoved) {
              lastActivityAt = Date.now()
            }
          }
        } catch {
          // ignore probe error
        } finally {
          probeInFlight = false
        }
      }

      if (settled) return
      const idleMs = Date.now() - lastActivityAt
      if (effectiveIdleMs > 0 && idleMs >= effectiveIdleMs) {
        killedByIdle = true
        terminateTree()
        return
      }
      emitProgress(true)
    }, tickMs)
    watchdogTimer.unref?.()

    const MAX_BUF = 1024 * 1024
    child.stdout?.on('data', (chunk) => {
      lastActivityAt = Date.now()
      stdoutBuf += String(chunk || '')
      if (stdoutBuf.length > MAX_BUF) stdoutBuf = stdoutBuf.slice(-MAX_BUF)
      emitProgress(false)
    })
    child.stderr?.on('data', (chunk) => {
      lastActivityAt = Date.now()
      stderrBuf += String(chunk || '')
      if (stderrBuf.length > MAX_BUF) stderrBuf = stderrBuf.slice(-MAX_BUF)
      emitProgress(false)
    })

    const finish = (code, errMsg = null) => {
      if (settled) return
      settled = true
      clearInterval(watchdogTimer)
      if (metaPollTimer) clearInterval(metaPollTimer)
      if (signal) signal.removeEventListener('abort', onAbort)

      readMetaFileIfGrown()
      if (metaFile) {
        try { fs.unlinkSync(metaFile) } catch {}
      }

      const cleanOut = stripAnsi(stdoutBuf).trim()
      const metaSource = selectWorkerMetaSource()
      const workerMeta = parseSaWorkerMetadata(metaSource)
      const cleanErr = stripAnsi(stderrBuf)
        .split(/\r?\n/)
        .filter((line) => !line.startsWith('[sa-worker:progress]'))
        .join('\n')
        .trim()
      const combined = cleanOut && cleanErr ? `${cleanOut}\n--- stderr ---\n${cleanErr}` : (cleanOut || cleanErr)
      const elapsedMs = Date.now() - startedAt

      let logPath = null
      let modelOutput = combined
      const isFailureOrTimeout = Boolean(killedByIdle || killedByTimeout || errMsg || (!killedByAbort && code !== 0))
      if (scratchDir && (combined.length > ARCHIVE_LOG_THRESHOLD_CHARS || isFailureOrTimeout)) {
        try {
          fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
          const safeTag = String(turnTag || '')
            .replace(/^m_[au]_/, '')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(-10)
          logPath = path.join(scratchDir, safeTag ? `step-${safeTag}-${stepIndex}.log` : `step-${stepIndex}.log`)
          const cleanMetaFallback = stripAnsi(metaBuf || '').trim()
          const failBanner = killedByIdle
            ? `[watchdog] 无活动看门狗超时（连续 ${Math.round(effectiveIdleMs / 1000)}s 无输出且无进程推进）`
            : killedByTimeout
              ? `[watchdog] 达到安全总上限 (${deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : policy.maxSec}s)`
              : errMsg
                ? `[error] ${errMsg}`
                : code !== 0
                  ? `[exit] code=${code}`
                  : ''
          const logPayload = [
            combined,
            cleanMetaFallback && !combined.includes(cleanMetaFallback.slice(0, 80)) ? `--- live meta log ---\n${cleanMetaFallback}` : '',
            failBanner
          ]
            .filter(Boolean)
            .join('\n\n')
          fs.writeFileSync(logPath, `${logPayload || '(empty output)'}\n`, { encoding: 'utf8', mode: 0o600 })
        } catch {
          logPath = null
        }
      }
      if (combined.length > MAX_INLINE_OUTPUT_CHARS) {
        const half = Math.floor(MAX_INLINE_OUTPUT_CHARS / 2) - 80
        modelOutput = `${combined.slice(0, half)}\n\n...[truncated ${combined.length - half * 2} chars${logPath ? `; full log saved to ${logPath}` : ''}]...\n\n${combined.slice(-half)}`
      }

      if (killedByAbort) {
        return resolve({
          ok: false,
          cancelled: true,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          error: '已取消执行',
          elapsedMs
        })
      }
      if (killedByIdle) {
        return resolve({
          ok: false,
          idleTimedOut: true,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          error: `无活动看门狗超时（连续 ${Math.round(effectiveIdleMs / 1000)}s 无输出且无进程推进）`,
          elapsedMs
        })
      }
      if (killedByTimeout) {
        const capSec = deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : policy.maxSec
        return resolve({
          ok: false,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          error: `达到安全总上限 (${capSec}s，可在界面点 +15m 续时或增大 timeout_s 重试)`,
          elapsedMs
        })
      }
      if (errMsg) {
        return resolve({
          ok: false,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          error: errMsg,
          elapsedMs
        })
      }
      return resolve({
        ok: code === 0,
        exitCode: code ?? 0,
        output: modelOutput,
        logPath,
        workerMeta,
        error: code === 0 ? null : (cleanErr.slice(-280) || `exit ${code}`),
        elapsedMs
      })
    }

    child.on('error', (err) => finish(-1, String(err?.message || err)))
    child.on('close', (code) => finish(code))
  })
}
