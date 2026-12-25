/**
 * Unified Runtime CLI Runner, Vendor Cooldown Persistence & Process Watchdogs.
 *
 * Re-exports all public symbols from:
 *   - `./cli-command-builders.mjs` (model identity, `/slash` adapter, headless command specs)
 *   - `./cli-event-parsers.mjs` (stream-json/JSONL event parsers, output & error extractors)
 */

import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildHeadlessCommandSpec,
  loadDeepSeekEnvKey,
  parseModelIdentity,
  readDshRuntimeModel,
  resolveProfile
} from './cli-command-builders.mjs'
import {
  extractBestCliError,
  extractProgressTail,
  extractReadableOutput,
  formatDeltaProgressLine,
  hasMeaningfulStderrActivity,
  isCoherentDeltaLine,
  normalizeDeltaProgressLine,
  parseStructuredCliEvent,
  stripAnsi
} from './cli-event-parsers.mjs'
import { runOrcaNativeHarnessWorker } from './orca-native-harness.mjs'

export {
  CLI_CAPABILITIES,
  CONTEXT_PRESETS,
  ROLE_EXECUTION_DEFAULTS,
  SLASH_COMMAND_CATALOG,
  VALID_CONTEXTS,
  VALID_EFFORTS,
  VENDOR_CAPABILITY_PROFILES,
  VENDOR_TIER_MODELS,
  buildCapabilityMatrix,
  buildHeadlessCommandSpec,
  expandSlashCommandPrompt,
  formatModelIdentity,
  loadDeepSeekEnvKey,
  parseAcpConfigOptionsRuntimeModel,
  parseDshRuntimeModelEvent,
  parseDshSessionRuntimeModel,
  parseModelIdentity,
  parseSlashInput,
  readDshRuntimeModel,
  resolveClaudeMcpArgs,
  resolveClaudeMcpIsolationMode,
  resolveEffectiveModelLabel,
  resolveVendorSlashDispatch,
  resolveWorkerExecutionProfile,
  selectBestVendorForSlash
} from './cli-command-builders.mjs'

export {
  extractBestCliError,
  extractProgressTail,
  extractReadableOutput,
  parseStructuredCliEvent,
  stripAnsi
} from './cli-event-parsers.mjs'

const DEFAULT_PATH = Array.from(
  new Set(
    [
      ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(os.homedir(), '.local', 'bin'),
      path.join(os.homedir(), 'bin'),
      '/usr/bin',
      '/bin'
    ].filter(Boolean)
  )
).join(path.delimiter)

const QUOTA_EXHAUSTION_ERROR_RE =
  /(?:you['’]ve\s+reached\s+your\s+(?:free\s+)?[^\n]{0,80}?usage\s+limit|usage\s+limit(?:\s+(?:reached|exceeded|for\s+now))?|quota\s*(?:exceeded|exhausted|depleted|limit)|insufficient[_\s-]*quota|credit(?:s)?\s+(?:exhausted|depleted|limit)|(?:exceeded|reached|hit)\s+(?:your\s+)?(?:rate|usage|quota)\s+limit|rate[_\s-]*limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|HTTP\s*429\b|配额(?:已)?耗尽|额度(?:已)?(?:耗尽|用完|触红线)|已达到[^\n]{0,24}(?:使用|调用)?上限|使用上限|限额将在[^\n]{0,40}重置|超出[^\n]{0,20}限额|\[1308\])/i

export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60 * 1000
const MIN_QUOTA_COOLDOWN_MS = 15 * 60 * 1000
const MAX_QUOTA_COOLDOWN_MS = 6 * 60 * 60 * 1000

/**
 * Split and normalize vendor/agent exclude tokens (supports comma/semicolon/whitespace-separated lists)
 * and expand aliases via `VENDOR_CAPABILITY_PROFILES` so e.g. `grok` <-> `xai`, `glm` <-> `zhipu` match reliably.
 */
export function normalizeExcludeVendorTokens(rawValues) {
  const set = new Set()
  const list = Array.isArray(rawValues) ? rawValues : rawValues ? [rawValues] : []
  for (const item of list) {
    if (item === null || item === undefined) continue
    for (const part of String(item).split(/[,;\s]+/)) {
      const raw = part.trim().toLowerCase()
      if (!raw) continue
      set.add(raw)
      const resolved = resolveProfile(raw)
      if (resolved) {
        set.add(resolved.id.toLowerCase())
        if (resolved.vendor) set.add(resolved.vendor.toLowerCase())
        if (resolved.orcaAgent) set.add(resolved.orcaAgent.toLowerCase())
        if (resolved.cliBin) set.add(resolved.cliBin.toLowerCase())
      }
    }
  }
  return set
}

export function isAgentExcluded(agent, excludedTokens) {
  if (!agent || typeof agent !== 'object') return false
  const excludedSet =
    excludedTokens instanceof Set ? excludedTokens : normalizeExcludeVendorTokens(excludedTokens)
  if (excludedSet.size === 0) return false
  const profile = resolveProfile(agent.id) || resolveProfile(agent.orcaAgent) || resolveProfile(agent.vendor)
  const tokens = [
    agent.id,
    agent.vendor,
    agent.orcaAgent,
    profile?.id,
    profile?.vendor,
    profile?.orcaAgent,
    profile?.cliBin
  ]
    .filter(Boolean)
    .map((t) => String(t).trim().toLowerCase())
  return tokens.some((tok) => excludedSet.has(tok))
}

/**
 * Detect vendor quota / usage-limit exhaustion errors (including Grok's curly apostrophe `You’ve`
 * and Chinese vendor limits such as `[1308][已达到 5 小时的使用上限…]`).
 */
export function isQuotaExhaustionError(errorText) {
  const clean = stripAnsi(String(errorText || '')).trim()
  if (!clean) return false
  return QUOTA_EXHAUSTION_ERROR_RE.test(clean)
}

function parseSingleResetTimestampMs(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const normalized = s.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    const ms = Date.parse(normalized)
    return Number.isFinite(ms) ? ms : null
  }
  const m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6] || 0)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const d = new Date(year, month - 1, day, hour, minute, second, 0)
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null
  }
  return d.getTime()
}

function extractResetTimestampMs(errorText, nowMs = Date.now()) {
  const clean = stripAnsi(String(errorText || '')).trim()
  if (!clean) return null
  const contextualPatterns = [
    /(?:将在|将于|reset(?:s)?(?:\s+(?:at|on|after))?|until|available\s+(?:at|after)|retry[\s-]*after)[^\n\d]{0,16}(\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/gi,
    /(\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)[^\n]{0,16}(?:重置|恢复|解封)/gi
  ]
  for (const re of contextualPatterns) {
    for (const match of clean.matchAll(re)) {
      const ts = parseSingleResetTimestampMs(match[1])
      if (ts !== null && ts > nowMs) return ts
    }
  }
  const tsPattern = /\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/gi
  let bestFutureTs = null
  for (const match of clean.matchAll(tsPattern)) {
    const ts = parseSingleResetTimestampMs(match[0])
    if (ts !== null && ts > nowMs) {
      bestFutureTs = ts
    }
  }
  return bestFutureTs
}

/**
 * Parse an upstream quota reset timestamp (ISO-8601 or `YYYY-MM-DD HH:MM:SS`) into a bounded
 * cooldown duration in ms (`15m..6h`), falling back to `DEFAULT_QUOTA_COOLDOWN_MS`.
 */
export function parseQuotaResetMs(errorText, nowMs = Date.now()) {
  const refNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const resetTs = extractResetTimestampMs(errorText, refNow)
  if (resetTs === null) return DEFAULT_QUOTA_COOLDOWN_MS
  const delta = resetTs - refNow
  if (!Number.isFinite(delta) || delta <= 0) return DEFAULT_QUOTA_COOLDOWN_MS
  return Math.max(MIN_QUOTA_COOLDOWN_MS, Math.min(MAX_QUOTA_COOLDOWN_MS, delta))
}

export function getVendorCooldownPath() {
  if (process.env.SA_VENDOR_COOLDOWN_PATH) return process.env.SA_VENDOR_COOLDOWN_PATH
  const home = process.env.HOME || os.homedir()
  return path.join(home, '.conductor', 'vendor-cooldowns.json')
}

/**
 * Read active (non-expired) persisted vendor cooldown entries from disk.
 */
export function readActiveVendorCooldowns({ cooldownPath = getVendorCooldownPath(), nowMs = Date.now() } = {}) {
  const active = {}
  try {
    if (!cooldownPath || !fs.existsSync(cooldownPath)) return active
    const parsed = JSON.parse(fs.readFileSync(cooldownPath, 'utf8'))
    const entries = parsed && typeof parsed.vendors === 'object' && parsed.vendors ? parsed.vendors : {}
    for (const [key, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== 'object') continue
      const expiresAt = Number(entry.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) continue
      const normKey = String(key || entry.vendor || entry.agentId || '').trim().toLowerCase()
      if (!normKey) continue
      active[normKey] = { ...entry, vendor: String(entry.vendor || normKey).trim().toLowerCase(), expiresAt }
    }
  } catch {
    // ignore corrupt/unreadable cooldown file
  }
  return active
}

/**
 * Atomically record a vendor/agent quota cooldown so concurrent `sa-worker` processes
 * immediately stop hammering a depleted vendor.
 */
export function recordVendorCooldown({
  vendor = '',
  agentId = '',
  reason = '',
  ttlMs = null,
  cooldownPath = getVendorCooldownPath(),
  nowMs = Date.now()
} = {}) {
  const profile = resolveProfile(agentId) || resolveProfile(vendor)
  const normVendor = String(vendor || profile?.vendor || agentId || '').trim().toLowerCase()
  const normAgentId = String(agentId || profile?.id || '').trim().toLowerCase()
  if (!normVendor) return null
  const envTtl = Number(process.env.SA_QUOTA_COOLDOWN_MS)
  const hasExplicitResetTs = extractResetTimestampMs(reason, nowMs) !== null
  const effectiveTtl =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
      ? Number(ttlMs)
      : hasExplicitResetTs
        ? parseQuotaResetMs(reason, nowMs)
        : Number.isFinite(envTtl) && envTtl > 0
          ? envTtl
          : DEFAULT_QUOTA_COOLDOWN_MS
  const existing = readActiveVendorCooldowns({ cooldownPath, nowMs })
  const entry = {
    vendor: normVendor,
    agentId: normAgentId || normVendor,
    reason: stripAnsi(String(reason || 'quota exhausted')).replace(/\s+/g, ' ').trim().slice(0, 240),
    recordedAt: nowMs,
    expiresAt: nowMs + effectiveTtl
  }
  existing[normVendor] = entry
  try {
    fs.mkdirSync(path.dirname(cooldownPath), { recursive: true, mode: 0o700 })
    const tmp = `${cooldownPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, updatedAt: new Date(nowMs).toISOString(), vendors: existing }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    )
    try {
      fs.chmodSync(tmp, 0o600)
    } catch {
      // ignore
    }
    fs.renameSync(tmp, cooldownPath)
  } catch {
    // ignore disk errors; in-memory return still usable
  }
  return entry
}

export function isAgentInVendorCooldown(agent, activeCooldowns) {
  if (!agent || !activeCooldowns || typeof activeCooldowns !== 'object') return false
  const keys = Object.keys(activeCooldowns)
  if (keys.length === 0) return false
  const cooledTokens = new Set()
  for (const key of keys) {
    const entry = activeCooldowns[key]
    for (const tok of normalizeExcludeVendorTokens([key, entry?.vendor, entry?.agentId])) {
      cooledTokens.add(tok)
    }
  }
  return isAgentExcluded(agent, cooledTokens)
}

/**
 * Parse POSIX `ps` elapsed CPU time (`MM:SS.cc`, `HH:MM:SS`, or `D-HH:MM:SS`) into seconds.
 */
export function parsePsCpuSeconds(raw) {
  const s = String(raw || '').trim()
  if (!s) return 0
  let days = 0
  let rest = s
  const dashIdx = s.indexOf('-')
  if (dashIdx !== -1) {
    days = Number(s.slice(0, dashIdx)) || 0
    rest = s.slice(dashIdx + 1)
  }
  const parts = rest.split(':').map((p) => Number(p))
  if (parts.some((n) => !Number.isFinite(n))) return 0
  let sec = days * 86400
  if (parts.length === 3) {
    sec += parts[0] * 3600 + parts[1] * 60 + parts[2]
  } else if (parts.length === 2) {
    sec += parts[0] * 60 + parts[1]
  } else if (parts.length === 1) {
    sec += parts[0]
  }
  return Math.max(0, Number(sec.toFixed(3)))
}

/**
 * Snapshot cumulative CPU seconds and live process count for `rootPid` and all recursive descendants.
 * Used by `runHeadlessWorker`'s idle & sliding-timeout watchdogs so active non-streaming CLIs
 * are never falsely killed while genuinely burning CPU.
 */
export function probeChildProcessTreeCpu(rootPid) {
  const target = Number(rootPid)
  if (!Number.isInteger(target) || target <= 0 || process.platform === 'win32') {
    return { alive: false, procCount: 0, totalCpuSec: 0 }
  }
  try {
    const raw = execFileSync('ps', ['-eo', 'pid=,ppid=,time='], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const childrenByParent = new Map()
    const cpuByPid = new Map()
    for (const line of String(raw || '').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line)
      if (!m) continue
      const pid = Number(m[1])
      const ppid = Number(m[2])
      const cpuSec = parsePsCpuSeconds(m[3])
      cpuByPid.set(pid, cpuSec)
      if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, [])
      childrenByParent.get(ppid).push(pid)
    }
    if (!cpuByPid.has(target)) {
      return { alive: false, procCount: 0, totalCpuSec: 0 }
    }
    const visited = new Set()
    const queue = [target]
    let totalCpuSec = 0
    while (queue.length > 0) {
      const cur = queue.shift()
      if (visited.has(cur)) continue
      visited.add(cur)
      totalCpuSec += cpuByPid.get(cur) || 0
      const kids = childrenByParent.get(cur) || []
      for (const k of kids) {
        if (!visited.has(k)) queue.push(k)
      }
    }
    return {
      alive: true,
      procCount: visited.size,
      totalCpuSec: Number(totalCpuSec.toFixed(3))
    }
  } catch {
    return { alive: false, procCount: 0, totalCpuSec: 0 }
  }
}

/**
 * Execute a silent background worker CLI process with live streaming progress,
 * clean timeout & abort handling, and clean final output extraction.
 */
export async function runHeadlessWorker({
  agent,
  prompt,
  cwd,
  mode = null,
  effort = null,
  model = null,
  context = null,
  allowGlobalMcp = false,
  mcpConfigPath = null,
  maxSubagents = null,
  executionBackend = process.env.SA_EXECUTION_BACKEND || 'auto',
  orcaNativeRunner = null,
  timeoutMs = 30 * 60 * 1000,
  slidingTimeout = false,
  maxTimeoutMs = 0,
  slidingExtendStepMs = 10 * 60 * 1000,
  slidingActivityWindowMs = 3 * 60 * 1000,
  idleTimeoutMs = 0,
  maxIdleCpuExtensions = 6,
  minIdleCpuDeltaSec = 0.5,
  watchdogIntervalMs = 20_000,
  deltaFlushIntervalMs = 4000,
  deltaMinChars = 48,
  probeProcessTree = null,
  signal = null,
  onProgress = null,
  spawnImpl = spawn
} = {}) {
  const effectiveBackend = String(executionBackend || 'auto').trim().toLowerCase()
  const shouldTryOrcaNative =
    effectiveBackend !== 'direct' &&
    (typeof orcaNativeRunner === 'function' || spawnImpl === spawn)

  if (shouldTryOrcaNative) {
    const nativeFn = typeof orcaNativeRunner === 'function' ? orcaNativeRunner : runOrcaNativeHarnessWorker
    const nativeRes = await nativeFn({
      agent,
      prompt,
      cwd,
      mode,
      effort,
      model,
      maxSubagents,
      timeoutMs,
      executionBackend: effectiveBackend,
      mcpConfigPath,
      signal,
      onProgress
    })
    if (nativeRes && !nativeRes.fallbackToDirect) {
      return nativeRes
    }
    if (nativeRes?.fallbackReason && typeof onProgress === 'function') {
      try {
        onProgress({ tail: `[harness] 回退直连 CLI: ${nativeRes.fallbackReason}`, elapsedMs: 0 })
      } catch {
        // ignore callback errors
      }
    }
    if (effectiveBackend === 'orca') {
      return {
        ok: false,
        exitCode: -1,
        output: '',
        error: `Orca 原生 Harness 不可用: ${nativeRes?.fallbackReason || 'unavailable'}`,
        elapsedMs: 0,
        harness: 'orca-native-chat'
      }
    }
  }

  const tmpOutFile =
    agent?.orcaAgent === 'codex' || agent?.orcaAgent === 'minimax-code'
      ? path.join(os.tmpdir(), `sa-${agent.orcaAgent}-out-${process.pid}-${crypto.randomBytes(4).toString('hex')}.txt`)
      : null

  let spec
  try {
    spec = buildHeadlessCommandSpec(agent, {
      prompt,
      cwd,
      outputFile: tmpOutFile,
      mode,
      effort,
      model,
      context,
      allowGlobalMcp,
      mcpConfigPath,
      maxSubagents
    })
  } catch (err) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      output: '',
      error: String(err?.message || err),
      elapsedMs: 0
    })
  }
  if (!spec) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      output: '',
      error: `Agent ${agent?.label || agent?.orcaAgent || agent?.id} 暂不支持静默后台执行`,
      elapsedMs: 0
    })
  }

  return new Promise((resolve) => {
    const startedAt = Date.now()
    let lastActivityAt = startedAt
    let stdoutBuf = ''
    let stderrBuf = ''
    let streamLineBuf = ''
    let structuredProgressLines = []
    let structuredFinalResult = ''
    let lastAssistantText = ''
    let structuredErrorMessage = ''
    let dshSessionId = ''
    let initModel = ''
    let connRefusedHits = 0
    let receivedStructuredContent = false
    let receivedTerminalResult = false
    let sawStreamEvents = false
    let failFastError = null
    let settled = false
    let killedByAbort = false
    let killedByTimeout = false
    let killedByIdle = false
    let lastEmitAt = 0
    let idleCpuExtensions = 0
    let slidingExtensions = 0
    let lastCpuSample = null
    const effectiveProbe =
      typeof probeProcessTree === 'function'
        ? probeProcessTree
        : spawnImpl === spawn && process.platform !== 'win32'
          ? probeChildProcessTreeCpu
          : null
    const effectiveMaxTimeoutMs =
      slidingTimeout && timeoutMs > 0
        ? Math.max(
            timeoutMs,
            maxTimeoutMs > 0 ? Number(maxTimeoutMs) : Math.min(7200_000, Math.max(timeoutMs * 2, 4800_000))
          )
        : timeoutMs
    let deadlineAt = timeoutMs > 0 ? startedAt + timeoutMs : 0
    const hardDeadlineAt = effectiveMaxTimeoutMs > 0 ? startedAt + effectiveMaxTimeoutMs : 0
    const effectiveSlidingStepMs = Math.max(50, Number(slidingExtendStepMs) || 10 * 60 * 1000)
    const effectiveSlidingWindowMs = Math.max(50, Number(slidingActivityWindowMs) || 3 * 60 * 1000)
    const effectiveMinCpuDelta = Math.max(0.05, Number(minIdleCpuDeltaSec) || 0.5)
    const isLocalEndpointAgent = Boolean(
      agent?.id === 'local-qwen' ||
      spec.cmd === 'opencode' ||
      String(agent?.model || '').startsWith('local-qwen/')
    )
    const isPosix = process.platform !== 'win32'
    const useProcessGroup = isPosix && spawnImpl === spawn

    const childEnv = {
      ...process.env,
      PATH: DEFAULT_PATH,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
      ...(spec.envPatch || {})
    }
    // Ensure pi/omp never pick up stray DEEPSEEK_API_KEY
    if (spec.cmd === 'pi' || spec.cmd === 'omp') {
      delete childEnv.DEEPSEEK_API_KEY
    } else if (spec.cmd === 'dsh' && !childEnv.DEEPSEEK_API_KEY) {
      const dsKey = loadDeepSeekEnvKey()
      if (dsKey) childEnv.DEEPSEEK_API_KEY = dsKey
    }

    const wantsStdin = spec.stdinText !== null && spec.stdinText !== undefined
    let child
    try {
      child = spawnImpl(spec.cmd, spec.args, {
        cwd: spec.cwd,
        env: childEnv,
        stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        ...(isPosix ? { detached: true } : {})
      })
    } catch (err) {
      cleanupTmp()
      return resolve({
        ok: false,
        exitCode: -1,
        output: '',
        error: String(err?.message || err),
        elapsedMs: Date.now() - startedAt
      })
    }

    function cleanupTmp() {
      if (tmpOutFile) {
        try {
          if (fs.existsSync(tmpOutFile)) fs.unlinkSync(tmpOutFile)
        } catch {
          // ignore
        }
      }
    }

    function killChildProcess(sig) {
      let sent = false
      if (useProcessGroup && child?.pid) {
        try {
          process.kill(-child.pid, sig)
          sent = true
        } catch {
          // fall back to direct child.kill
        }
      }
      if (!sent) {
        try {
          child.kill(sig)
        } catch {
          // ignore
        }
      }
    }

    function terminateChild(hardDelayMs = 3000) {
      killChildProcess('SIGTERM')
      const hardTimer = setTimeout(() => {
        killChildProcess('SIGKILL')
      }, hardDelayMs)
      hardTimer.unref?.()
    }

    const onAbort = () => {
      killedByAbort = true
      terminateChild()
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    function sampleCpuProgress() {
      if (!effectiveProbe || !child?.pid) return { alive: false, procCount: 0, deltaCpuSec: 0 }
      const snap = effectiveProbe(child.pid)
      if (!snap || !snap.alive) return { alive: false, procCount: 0, deltaCpuSec: 0 }
      const prevSec = lastCpuSample ? Number(lastCpuSample.totalCpuSec || 0) : 0
      const curSec = Number(snap.totalCpuSec || 0)
      const deltaCpuSec = Math.max(0, Number((curSec - prevSec).toFixed(3)))
      lastCpuSample = { totalCpuSec: curSec, procCount: Number(snap.procCount || 1) }
      return { alive: true, procCount: Number(snap.procCount || 1), deltaCpuSec }
    }

    function pushWatchdogProgress(msg) {
      if (!msg) return
      structuredProgressLines.push(msg)
      if (structuredProgressLines.length > 24) structuredProgressLines = structuredProgressLines.slice(-24)
      if (typeof onProgress === 'function') {
        lastEmitAt = Date.now()
        try {
          onProgress({ tail: msg, elapsedMs: Date.now() - startedAt })
        } catch {
          // ignore
        }
      }
    }

    const useSlidingDeadline = Boolean(slidingTimeout && timeoutMs > 0 && hardDeadlineAt > deadlineAt)
    const timer =
      timeoutMs > 0 && !useSlidingDeadline
        ? setTimeout(() => {
            killedByTimeout = true
            terminateChild()
          }, timeoutMs)
        : null

    const deadlineTimer = useSlidingDeadline
      ? setInterval(() => {
          if (settled) return
          const now = Date.now()
          if (now < deadlineAt) return
          const recentlyActive = now - lastActivityAt <= effectiveSlidingWindowMs
          let cpuActive = false
          if (!recentlyActive) {
            const cpu = sampleCpuProgress()
            cpuActive = cpu.alive && cpu.deltaCpuSec >= effectiveMinCpuDelta
          }
          if ((recentlyActive || cpuActive) && deadlineAt < hardDeadlineAt) {
            deadlineAt = Math.min(hardDeadlineAt, deadlineAt + effectiveSlidingStepMs)
            slidingExtensions += 1
            pushWatchdogProgress(
              `[watchdog] 检测到持续进展，自动顺延上限至 ${Math.round((deadlineAt - startedAt) / 1000)}s`
            )
            return
          }
          killedByTimeout = true
          terminateChild()
        }, Math.max(25, Math.min(15_000, Number(watchdogIntervalMs) || Math.floor(timeoutMs / 4) || 1000)))
      : null
    deadlineTimer?.unref?.()

    const idleTimer =
      idleTimeoutMs > 0
        ? setInterval(() => {
            if (settled) return
            const now = Date.now()
            if (now - lastActivityAt >= idleTimeoutMs) {
              if (idleCpuExtensions < Math.max(0, Number(maxIdleCpuExtensions) || 0)) {
                const cpu = sampleCpuProgress()
                if (cpu.alive && cpu.deltaCpuSec >= effectiveMinCpuDelta) {
                  lastActivityAt = now
                  idleCpuExtensions += 1
                  pushWatchdogProgress(
                    `[watchdog] 进程树持续活跃（CPU +${cpu.deltaCpuSec.toFixed(1)}s，进程数 ${cpu.procCount}），继续等待…`
                  )
                  return
                }
              }
              killedByIdle = true
              terminateChild()
            }
          }, Math.max(50, Math.min(20_000, Number(watchdogIntervalMs) || 20_000)))
        : null
    idleTimer?.unref?.()

    const emitProgress = (force = false) => {
      if (typeof onProgress !== 'function') return
      const now = Date.now()
      if (!force && now - lastEmitAt < 650) return
      let tailText = ''
      if (spec.streamProtocol) {
        if (structuredProgressLines.length > 0) {
          tailText = structuredProgressLines.slice(-4).join('\n')
        } else if (stderrBuf.trim()) {
          tailText = extractProgressTail(stderrBuf)
        } else {
          return
        }
      } else {
        tailText = extractProgressTail(stdoutBuf || stderrBuf)
      }
      if (!tailText) return
      lastEmitAt = now
      try {
        onProgress({
          tail: tailText,
          elapsedMs: now - startedAt
        })
      } catch {
        // ignore callback errors
      }
    }

    const effectiveDeltaFlushMs =
      deltaFlushIntervalMs === null || deltaFlushIntervalMs === undefined
        ? 4000
        : Math.max(0, Number(deltaFlushIntervalMs) || 0)
    const effectiveDeltaMinChars = Math.max(8, Number(deltaMinChars) || 48)
    let deltaBuf = ''
    let deltaBufKind = ''
    let deltaBufStartedAt = 0
    let lastDeltaFlushAt = 0
    let pendingDeltaLine = ''

    function resetDeltaCoalescer() {
      deltaBuf = ''
      deltaBufKind = ''
      deltaBufStartedAt = 0
      pendingDeltaLine = ''
    }

    function pushDeltaProgressLine(formattedLine, now) {
      if (!formattedLine) return false
      structuredProgressLines.push(formattedLine)
      if (structuredProgressLines.length > 24) structuredProgressLines = structuredProgressLines.slice(-24)
      lastDeltaFlushAt = now
      pendingDeltaLine = ''
      return true
    }

    function ingestSilentDelta(ev, now) {
      const rawDelta = typeof ev.deltaText === 'string' ? ev.deltaText : ''
      if (!rawDelta) return false
      const kind = ev.deltaKind === 'thinking' ? 'thinking' : 'text'
      let emitted = false

      if (deltaBufKind && deltaBufKind !== kind) {
        const prevClean = normalizeDeltaProgressLine(deltaBuf)
        if (isCoherentDeltaLine(prevClean)) {
          pendingDeltaLine = formatDeltaProgressLine(prevClean, deltaBufKind)
        }
        deltaBuf = ''
        deltaBufStartedAt = 0
      }

      if (!deltaBuf) deltaBufStartedAt = now
      deltaBufKind = kind
      deltaBuf += rawDelta
      if (deltaBuf.length > 2048) deltaBuf = deltaBuf.slice(-2048)

      const canEmitNow = lastDeltaFlushAt === 0 || now - lastDeltaFlushAt >= effectiveDeltaFlushMs

      if (/[\r\n]/.test(deltaBuf)) {
        const parts = deltaBuf.split(/\r?\n/)
        const completed = parts.slice(0, -1)
        deltaBuf = parts.at(-1) || ''
        deltaBufStartedAt = deltaBuf ? now : 0
        const coherent = [...completed].reverse().map(normalizeDeltaProgressLine).find(isCoherentDeltaLine)
        if (coherent) {
          const formatted = formatDeltaProgressLine(coherent, kind)
          if (canEmitNow) {
            emitted = pushDeltaProgressLine(formatted, now)
          } else {
            pendingDeltaLine = formatted
          }
        }
        return emitted
      }

      const curClean = normalizeDeltaProgressLine(deltaBuf)
      const longEnough = curClean.length >= effectiveDeltaMinChars
      const staleEnough =
        deltaBufStartedAt > 0 &&
        effectiveDeltaFlushMs > 0 &&
        now - deltaBufStartedAt >= effectiveDeltaFlushMs &&
        isCoherentDeltaLine(curClean)

      if ((longEnough || staleEnough) && canEmitNow && isCoherentDeltaLine(curClean)) {
        emitted = pushDeltaProgressLine(formatDeltaProgressLine(curClean, kind), now)
        deltaBuf = ''
        deltaBufStartedAt = 0
        return emitted
      }

      if (pendingDeltaLine && canEmitNow) {
        emitted = pushDeltaProgressLine(pendingDeltaLine, now)
        return emitted
      }

      return false
    }

    const MAX_BUF = 512 * 1024
    child.stdout?.on('data', (chunk) => {
      const now = Date.now()
      lastActivityAt = now
      const str = String(chunk || '')
      stdoutBuf += str
      if (stdoutBuf.length > MAX_BUF) stdoutBuf = stdoutBuf.slice(-MAX_BUF)
      if (isLocalEndpointAgent && !receivedStructuredContent && /ECONNREFUSED/i.test(str)) {
        connRefusedHits += (str.match(/ECONNREFUSED/gi) || []).length
        if (connRefusedHits >= 2 && !failFastError) {
          failFastError = 'ECONNREFUSED: 本地推理服务未启动或拒绝连接，已快速熔断'
          terminateChild(1000)
        }
      }
      if (spec.streamProtocol) {
        streamLineBuf += str
        const lines = streamLineBuf.split(/\r?\n/)
        streamLineBuf = lines.pop() || ''
        let gotStructured = false
        for (const ln of lines) {
          const ev = parseStructuredCliEvent(ln, spec.streamProtocol)
          if (!ev) continue
          sawStreamEvents = true
          if (ev.sessionId) dshSessionId = ev.sessionId
          if (ev.initModel) initModel = ev.initModel
          if (ev.silentDelta) {
            if (ingestSilentDelta(ev, now)) gotStructured = true
          } else if (ev.progressLine) {
            resetDeltaCoalescer()
            structuredProgressLines.push(ev.progressLine)
            if (structuredProgressLines.length > 24) structuredProgressLines = structuredProgressLines.slice(-24)
            gotStructured = true
          }
          if (ev.assistantText) {
            lastAssistantText = ev.assistantText
            receivedStructuredContent = true
          }
          if (ev.finalResult) {
            structuredFinalResult = ev.finalResult
            receivedStructuredContent = true
          }
          if (ev.terminalResult) {
            receivedTerminalResult = true
          }
          if (ev.clearTransientError) {
            structuredErrorMessage = ''
          }
          if (ev.errorMessage) structuredErrorMessage = ev.errorMessage
        }
        if (gotStructured) {
          emitProgress(true)
        } else if (!sawStreamEvents && stderrBuf.trim()) {
          emitProgress(false)
        }
        return
      }
      emitProgress(false)
    })
    child.stderr?.on('data', (chunk) => {
      const str = String(chunk || '')
      if (hasMeaningfulStderrActivity(str)) {
        lastActivityAt = Date.now()
      }
      stderrBuf += str
      if (stderrBuf.length > MAX_BUF) stderrBuf = stderrBuf.slice(-MAX_BUF)
      if (isLocalEndpointAgent && !receivedStructuredContent && /ECONNREFUSED/i.test(str)) {
        connRefusedHits += (str.match(/ECONNREFUSED/gi) || []).length
        if (connRefusedHits >= 2 && !failFastError) {
          failFastError = 'ECONNREFUSED: 本地推理服务未启动或拒绝连接，已快速熔断'
          terminateChild(1000)
        }
      }
      emitProgress(false)
    })

    if (spec.stdinText !== null && spec.stdinText !== undefined) {
      try {
        child.stdin?.write(spec.stdinText)
        child.stdin?.end()
      } catch {
        // ignore EPIPE
      }
    } else {
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
    }

    const finish = (code, errMsg = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (deadlineTimer) clearInterval(deadlineTimer)
      if (idleTimer) clearInterval(idleTimer)
      if (signal) signal.removeEventListener('abort', onAbort)

      let finalOutput = ''
      if (tmpOutFile && fs.existsSync(tmpOutFile)) {
        try {
          finalOutput = fs.readFileSync(tmpOutFile, 'utf8').trim()
        } catch {
          // fallback to stdout
        }
      }
      cleanupTmp()

      if (spec.streamProtocol && streamLineBuf.trim()) {
        const tailEv = parseStructuredCliEvent(streamLineBuf, spec.streamProtocol)
        if (tailEv?.sessionId) dshSessionId = tailEv.sessionId
        if (tailEv?.initModel) initModel = tailEv.initModel
        if (tailEv?.assistantText) lastAssistantText = tailEv.assistantText
        if (tailEv?.finalResult) structuredFinalResult = tailEv.finalResult
        if (tailEv?.terminalResult) receivedTerminalResult = true
        if (tailEv?.clearTransientError) structuredErrorMessage = ''
        if (tailEv?.errorMessage) structuredErrorMessage = tailEv.errorMessage
      }
      if (!finalOutput && structuredFinalResult) {
        finalOutput = structuredFinalResult
      }
      if (!finalOutput && lastAssistantText) {
        finalOutput = lastAssistantText
      }
      if (!finalOutput) {
        finalOutput = spec.streamProtocol
          ? extractReadableOutput(stdoutBuf, spec.streamProtocol)
          : stripAnsi(stdoutBuf).trim()
      }
      const cleanErr = stripAnsi(stderrBuf).trim()
      const elapsedMs = Date.now() - startedAt
      const runtimeModel = spec.cmd === 'dsh' && dshSessionId
        ? readDshRuntimeModel({ sessionId: dshSessionId, cwd: spec.cwd })
        : initModel
          ? { model: parseModelIdentity(initModel)?.model || initModel, source: 'cli-init' }
          : null
      const withRuntimeModel = (result) =>
        resolve({
          ...result,
          ...(runtimeModel ? { runtimeModel } : {}),
          ...(slidingExtensions > 0 ? { slidingExtensions } : {}),
          ...(idleCpuExtensions > 0 ? { idleCpuExtensions } : {})
        })

      if (killedByAbort) {
        return withRuntimeModel({ ok: false, cancelled: true, exitCode: code ?? -1, output: finalOutput, error: '已取消执行', elapsedMs })
      }
      if (killedByIdle) {
        return withRuntimeModel({
          ok: false,
          idleTimedOut: true,
          exitCode: code ?? -1,
          output: finalOutput,
          error: `无活动超时（连续 ${Math.round(idleTimeoutMs / 1000)}s 无输出）`,
          elapsedMs
        })
      }
      if (killedByTimeout) {
        const effectiveLimitSec = Math.round(
          (useSlidingDeadline && deadlineAt > startedAt ? deadlineAt - startedAt : timeoutMs) / 1000
        )
        return withRuntimeModel({
          ok: false,
          exitCode: code ?? -1,
          output: finalOutput,
          error: `后台执行超时（>${effectiveLimitSec}s）`,
          elapsedMs
        })
      }
      if (failFastError) {
        return withRuntimeModel({ ok: false, exitCode: code && code !== 0 ? code : 1, output: finalOutput, error: failFastError, elapsedMs })
      }
      if (errMsg) {
        return withRuntimeModel({ ok: false, exitCode: code ?? -1, output: finalOutput, error: errMsg, elapsedMs })
      }
      if (
        spec.streamProtocol === 'zcode-stream-json' &&
        sawStreamEvents &&
        code === 0 &&
        !receivedTerminalResult &&
        !structuredFinalResult &&
        !lastAssistantText
      ) {
        return withRuntimeModel({
          ok: false,
          exitCode: 1,
          output: '',
          error: 'ZCode stream-json exited 0 without terminal result record',
          elapsedMs
        })
      }
      if (code === 0 && !structuredErrorMessage && (finalOutput || cleanErr)) {
        return withRuntimeModel({
          ok: true,
          exitCode: 0,
          output: finalOutput || cleanErr,
          error: null,
          elapsedMs
        })
      }
      return withRuntimeModel({
        ok: false,
        exitCode: code && code !== 0 ? code : 1,
        output: finalOutput,
        error: structuredErrorMessage || extractBestCliError(cleanErr, finalOutput, `进程退出码 ${code}`),
        elapsedMs
      })
    }

    child.on('error', (err) => finish(-1, String(err?.message || err)))
    child.on('close', (code) => finish(code))
  })
}
