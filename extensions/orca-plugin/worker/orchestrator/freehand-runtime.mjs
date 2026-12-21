/**
 * Freehand Supervisor Runtime for Orca Super-Agent (v4.1).
 *
 * Inspired by Microsoft Research's `microsoft/FreeHand`
 * ("The Bitter Lesson Comes to Agent Harnesses"):
 *   1. Minimalist ~200-word descriptive runtime prompt (no rigid multi-step recipes).
 *   2. One single tool: `bash(command, timeout_s?)` — the model picks its own timeouts,
 *      runs git/tests/scripts directly, or delegates silently to 12 subscribed CLIs via
 *      `sa-worker` (zero Orca popup tabs).
 *   3. Model-managed editable context file (`$SA_MEMORY_FILE` at
 *      `~/.conductor/threads/<threadId>/memory.md`) — the model prunes & curates its
 *      own durable memory instead of opaque fixed-threshold compaction.
 *   4. Live Meter appended every turn (step budget, elapsed time, context size,
 *      memory file size, and live CodexBar vendor quotas).
 */

import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

import {
  extractProgressTail,
  getBlockedFleetHosts,
  getFleetHosts,
  getLocalHostId,
  isLocalFleetHost,
  stripAnsi
} from '../runtime/index.mjs'
import { CODEXBAR_SNAPSHOT_PATH, ROUTING_POLICY_PATH, SUPER_AGENT_ROSTER } from './super-agent.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_BIN_DIR = path.resolve(__dirname, '..', '..', 'bin')
export const DEFAULT_THREADS_DIR = path.join(os.homedir(), '.conductor', 'threads')

const DEFAULT_SHELL_PATH = `${PLUGIN_BIN_DIR}:/opt/homebrew/bin:/usr/local/bin:${path.join(os.homedir(), '.local', 'bin')}:${path.join(os.homedir(), 'bin')}:/usr/bin:/bin:${process.env.PATH || ''}`

export const DEFAULT_FREEHAND_MAX_STEPS = 15
export const MAX_ADAPTIVE_TIMEOUT_SEC = 7200
const MAX_INLINE_OUTPUT_CHARS = 7000
const ARCHIVE_LOG_THRESHOLD_CHARS = 2000
const MAX_MEMORY_READ_CHARS = 14000
const MAX_MEMORY_WRITE_CHARS = 64000

/**
 * Role-adaptive timeout policy (v4.7.1):
 * Replaces rigid wall-clock killing with an activity watchdog (idleSec) + generous safety ceiling (maxSec).
 * While a worker emits output, consumes CPU, or updates scratch/repo files, it auto-extends up to maxSec
 * (and the user can live-extend +15m from the UI at any time).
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
      // implement / architect / debug / default coding worker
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
  // Guardrail against LLM under-estimating coding/architect budgets (e.g. passing 1200s on a heavy rework)
  // while preserving short explicit timeouts (<=120s) used in quick probes & unit tests.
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
  // Formats: MM:SS.ss, HH:MM:SS, D-HH:MM:SS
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
 * walks the full descendant tree via BFS (`ppid` + `pgid`) so detached headless CLIs
 * (`claude`, `codex`, `pi`, `zcode`) and their nested `pytest`/subagent children are
 * accurately counted even when they create a nested PGID.
 * Probes ONLY this job's own `outputFilePath` and `cwd/.git` metadata (never scans
 * sibling files in a shared `scratchDir`).
 */
export async function probeProcessGroupActivity(rootPid, { scratchDir = '', outputFilePath = '', cwd = '' } = {}) {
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
      // BFS all descendants starting from rootPid + any process in rootPid's process group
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
        // Exclude persistent MCP helper sidecars & outer sa-worker shell wrapper from worker concurrency count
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
 * Minimalist ~190-word descriptive runtime prompt (Freehand principle):
 * describes ONLY the environment primitives, leaving all problem-solving strategy to the model.
 */
export function buildFreehandSystemPrompt({
  worktreeName,
  worktreePath,
  memoryFile,
  scratchDir,
  roleBindings = null,
  disabledVendors = null,
  targetHost = null
}) {
  const localHostId = getLocalHostId()
  const fleetHosts = getFleetHosts()
  const blockedHosts = getBlockedFleetHosts()
  const pinnedEntries =
    roleBindings && typeof roleBindings === 'object'
      ? Object.entries(roleBindings).filter(([, agentId]) => typeof agentId === 'string' && agentId && agentId !== 'auto')
      : []
  const disabledList = Array.isArray(disabledVendors)
    ? disabledVendors.map((v) => String(v || '').trim()).filter(Boolean)
    : []
  const cleanHost = String(targetHost || localHostId).trim().toLowerCase()
  const hostObj = fleetHosts.find((h) => h.id === cleanHost) || null
  const blockedNote = blockedHosts.length > 0 ? `, blocked: ${blockedHosts.join(',')}` : ''
  const fleetSummary = fleetHosts
    .map((h) => `${h.id}(${h.os}${h.supportsEgo ? '+ego' : ''})`)
    .join(', ')
  const lines = [
    'You are the single-pane Super-Agent Router in Orca (dsh-superagent; PURE DISPATCHER). Reply with a single JSON object (or one JSON per line for parallel bash; no prose/XML/DSML):',
    '1) Dispatch worker/fleet (no `(... & wait)` or `> file 2>&1`): {"action":"bash","command":"<cmd>","timeout_s":"auto","label":"<short Chinese label>"}',
    '2) Ask ONE concrete decision if ambiguous/high-impact: {"action":"ask","question":"<Chinese question>","options":["<opt1>","<opt2>"],"context":"<1-2 facts>"}',
    '3) Finish in concise honest Chinese Markdown: {"action":"reply","content":"<summary>"}',
    '',
    'Runtime:',
    `- Workspace: ${worktreeName || 'default'} (${worktreePath || os.homedir()})`,
    `- Memory ($SA_MEMORY_FILE): ${memoryFile}`,
    `- Scratch ($SA_SCRATCH_DIR): ${scratchDir}`,
    '- Workers: `sa-worker --agent auto --role <research|architect|implement|review|debug> [--mode <plan|build>] [--effort <low|medium|high|max>] [--output-file "$SA_SCRATCH_DIR/<file>.md"] [--with-memory] "<brief>"`. Use `--agent auto` unless named, Chinese `"label"`, distinct `--output-file` scratch names, delegate planning to `--role architect` + blackboard (`$SA_BLACKBOARD_BRIEF_FILE`).',
    '- Parallelism: `low` for small fixes; `medium` for features/tests; `high` for architecture/hard debug. One JSON per line for parallel workers; parallel repo `build` auto-isolates worktrees.',
    `- Fleet (${fleetHosts.length} nodes${blockedNote}): \`sa-fleet --list\` or \`sa-fleet [--host <node>|--hosts <a,b>] [--ego] "<cmd>"\`.`,
    '- memfw: `sa-mem search|show|handoff|propose` or `reply.memoryProposals` (user confirm card).'
  ]
  if (cleanHost === 'auto') {
    lines.push(
      `- Target machine ($SA_TARGET_HOST): auto — pick the most suitable authorized fleet machine(s) via \`sa-fleet\` based on OS/role (${fleetSummary}${blockedNote}).`
    )
  } else if (hostObj && !isLocalFleetHost(hostObj.id)) {
    lines.push(
      `- Default target machine ($SA_TARGET_HOST): ${hostObj.id} (${hostObj.label}, ${hostObj.os}) — execute remote operations via \`sa-fleet --host ${hostObj.id} "<cmd>"\`${hostObj.supportsEgo ? ` (or \`--ego "<js>"\` for browser tasks)` : ''}.`
    )
  }
  if (pinnedEntries.length > 0) {
    lines.push(
      `- Pinned role bindings (applied automatically by \`sa-worker --role <role>\`): ${pinnedEntries.map(([r, a]) => `${r}=${a}`).join(', ')}`
    )
  }
  if (disabledList.length > 0) {
    lines.push(
      `- Disabled vendors (policy-enforced across routing & failover): ${disabledList.join(', ')}`
    )
  }
  lines.push(
    '',
    'Rules (enforced at runtime):',
    '- NEVER run `git`/`ls`/`cat`/`rg`/`grep`/edits on repo files yourself (blocked). Only read `$SA_MEMORY_FILE`/`$SA_SCRATCH_DIR`; delegate repo work via `sa-worker`.',
    '- NEVER run `ps`/`date`/`for` to poll running workers; live job status is automatically injected in `[Active Background Jobs]`.',
    '- Verify unfamiliar frameworks via fast `research` worker before asking.',
    '- After `implement` edits, run cross-vendor `--role review --exclude-vendor <coder-vendor>` before replying.',
    '- Name workers by real model/brand (e.g. `MiniMax-M4`, `豆包 2.2`, `GLM-5.3`), not legacy IDs (`minimax-m3`, `doubao-21`).',
    '- A live [METER] accompanies every step.'
  )
  return lines.join('\n')
}

export function ensureThreadWorkspace(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const safeId = String(threadId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  const dir = path.join(threadsBaseDir, safeId)
  const scratchDir = path.join(dir, 'scratch')
  const memoryFile = path.join(dir, 'memory.md')
  const rosterFile = path.join(scratchDir, 'roster.json')
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(memoryFile)) {
    fs.writeFileSync(memoryFile, '', { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(memoryFile, 0o600)
    } catch {
      // ignore on platforms without chmod
    }
  }
  return { dir, scratchDir, memoryFile, rosterFile }
}

export function statThreadMemoryFile(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const safeId = String(threadId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  const memoryFile = path.join(threadsBaseDir, safeId, 'memory.md')
  try {
    const st = fs.statSync(memoryFile)
    return { path: memoryFile, bytes: st.size || 0 }
  } catch {
    return { path: memoryFile, bytes: 0 }
  }
}

export function readThreadMemoryFile(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const { memoryFile } = ensureThreadWorkspace(threadId, threadsBaseDir)
  try {
    const raw = fs.readFileSync(memoryFile, 'utf8')
    const bytes = Buffer.byteLength(raw, 'utf8')
    const lines = raw ? raw.split(/\r?\n/).length : 0
    return {
      path: memoryFile,
      content: raw.length > MAX_MEMORY_READ_CHARS ? raw.slice(-MAX_MEMORY_READ_CHARS) : raw,
      bytes,
      lines
    }
  } catch {
    return { path: memoryFile, content: '', bytes: 0, lines: 0 }
  }
}

export function writeThreadMemoryFile(threadId, content, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const { memoryFile } = ensureThreadWorkspace(threadId, threadsBaseDir)
  const clean = String(content ?? '').slice(0, MAX_MEMORY_WRITE_CHARS)
  const tmp = `${memoryFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, clean, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {
    // ignore on platforms without chmod
  }
  fs.renameSync(tmp, memoryFile)
  const bytes = Buffer.byteLength(clean, 'utf8')
  const lines = clean ? clean.split(/\r?\n/).length : 0
  return { ok: true, path: memoryFile, bytes, lines }
}

export function clearThreadMemoryFile(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  return writeThreadMemoryFile(threadId, '', threadsBaseDir)
}

/**
 * Sliding-window hygiene for long Freehand loops: keep the latest N [BASH ...] tool
 * outputs verbatim while compacting older intermediate outputs into a 1-line summary
 * pointing to their full scratch log (never touches $SA_MEMORY_FILE or user messages).
 */
export function compactFreehandLoopMessages(loopMessages, { keepRecentResults = 4 } = {}) {
  if (!Array.isArray(loopMessages)) return
  const bashMsgIndices = []
  for (let i = 0; i < loopMessages.length; i += 1) {
    const m = loopMessages[i]
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[BASH ')) {
      bashMsgIndices.push(i)
    }
  }
  const cutoff = bashMsgIndices.length - keepRecentResults
  if (cutoff <= 0) return { compacted: false, compactedCount: 0, compactedChars: 0 }
  let compactedCount = 0
  let compactedChars = 0
  for (let k = 0; k < cutoff; k += 1) {
    const idx = bashMsgIndices[k]
    const msg = loopMessages[idx]
    if (msg._compacted) continue
    const origLen = msg.content.length
    const firstLine = msg.content.split('\n')[0] || '[BASH]'
    const logMatch = msg.content.match(/full log saved to ([^\]]+)/)
    const logHint = msg._logPath || (logMatch ? logMatch[1].trim() : null)
    msg.content = `${firstLine}\n[compacted earlier tool output (${origLen} chars)${logHint ? `; full log: ${logHint}` : ''}]`
    msg._compacted = true
    compactedCount += 1
    compactedChars += origLen
  }
  return { compacted: compactedCount > 0, compactedCount, compactedChars }
}

export function formatMeter({
  step,
  maxSteps,
  elapsedMs,
  ctxChars,
  memoryBytes,
  memoryLines,
  roster = []
}) {
  const sec = Math.max(0, Math.round(Number(elapsedMs || 0) / 1000))
  const ctxK = ctxChars >= 1000 ? `${(ctxChars / 1000).toFixed(1)}k` : `${ctxChars}`
  const memStr = memoryBytes >= 1024 ? `${(memoryBytes / 1024).toFixed(1)}KB` : `${memoryBytes}B`
  const quotaItems = (roster || [])
    .filter((a) => a.available && !a.depleted)
    .sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
    .slice(0, 6)
    .map((a) => `${a.id}:${a.remainingPct !== null && a.remainingPct !== undefined ? `${a.remainingPct}%` : 'ok'}`)
    .join(', ')

  return `[METER] step=${step}/${maxSteps} | elapsed=${sec}s | ctx=${ctxK} chars | memory=${memStr} (${memoryLines}L)${quotaItems ? ` | quotas: ${quotaItems}` : ''}`
}

/**
 * Format a compact real-time `[Active Background Jobs]` block for Brain turn context
 * (both `new` turns and `async_wakeup` turns) so Brain always knows which background jobs
 * are alive, their elapsed/last-alive times, real `agentId`, and `outputFile`, preventing
 * blocked `ps`/`date`/`for` polling or false failure claims.
 */
export function formatActiveBackgroundJobsBlock(jobs = [], { nowMs = Date.now(), excludeJobId = null } = {}) {
  const list = (Array.isArray(jobs) ? jobs : []).filter((j) => {
    if (!j) return false
    const id = j.id || j.jobId
    if (excludeJobId && id === excludeJobId) return false
    const status = String(j.status || 'running').toLowerCase()
    return status === 'running' || status === 'working'
  })
  if (list.length === 0) return ''

  const resolveAgentId = (j) => {
    const candidates = [
      j.pill?.agentId,
      j.act?._resolvedAgent,
      j.agentId
    ]
    for (const c of candidates) {
      const clean = String(c || '').trim()
      if (clean && clean !== 'sa-worker' && clean !== 'auto') return clean
    }
    const cmdMatch = String(j.act?.command || '').match(/(?:^|\s)(?:--agent|-a)\s+([a-zA-Z0-9._-]+)/)
    if (cmdMatch?.[1] && cmdMatch[1].toLowerCase() !== 'auto') return cmdMatch[1]
    return String(j.pill?.agentId || j.agentId || 'worker').trim()
  }

  const lines = list.map((j) => {
    const p = j.pill || {}
    const jobId = j.id || j.jobId || 'unknown'
    const title = String(p.title || j.title || j.act?.label || '后台任务').replace(/\s+/g, ' ').trim()
    const agentId = resolveAgentId(j)
    const startedAt = Number(j.startedAt || p.startedAt || nowMs)
    const elapsedSec =
      typeof j.elapsedSec === 'number' && Number.isFinite(j.elapsedSec)
        ? Math.max(0, Math.round(j.elapsedSec))
        : Math.max(0, Math.round((nowMs - startedAt) / 1000))
    const lastAliveAt = Number(p.lastAliveAt || j.lastAliveAt || 0)
    const lastAliveSec =
      typeof j.lastAliveSec === 'number' && Number.isFinite(j.lastAliveSec)
        ? Math.max(0, Math.round(j.lastAliveSec))
        : lastAliveAt > 0
          ? Math.max(0, Math.round((nowMs - lastAliveAt) / 1000))
          : Math.max(0, Math.round(Number(p.idleMs ?? j.idleMs ?? 0) / 1000))
    const outputFile = String(p.outputFilePath || j.outputFilePath || j.outputFile || '').trim() || 'none'
    const procCount = Number(p.procCount ?? j.procCount ?? 1)
    const state = String(p.activityState || j.activityState || 'active')
    const procs = procCount > 1 ? ` · ${procCount} procs` : ''
    const tailRaw = String(p.progressTail || j.progressTail || '').replace(/\s+/g, ' ').trim()
    const tail = tailRaw ? ` | tail: ${tailRaw.slice(-100)}` : ''
    return `- jobId=${jobId} | title="${title}" | agentId=${agentId} | elapsedSec=${elapsedSec}s | lastAliveSec=${lastAliveSec}s | outputFile=${outputFile} | state=${state}${procs}${tail}`
  })

  return `[Active Background Jobs (${list.length}) — LIVE & actively monitored by Conductor watchdog; do NOT run ps/date/for to poll them, do NOT report them as failed, and do NOT re-dispatch unless user asks]\n${lines.join('\n')}`
}

function unescapeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Detect raw/broken protocol output (malformed JSON or leaked DSML/XML tool tags)
 * so the supervisor loop triggers a format-correction retry instead of leaking raw
 * protocol syntax into the user-facing chat bubble.
 */
const DSML_PREFIX_RE = /(?:[｜|]\s*)+DSML(?:\s*[｜|])+/i

export function looksLikeMalformedProtocolOutput(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  if (/"action"\s*:/.test(s) || s.startsWith('{')) return true
  if (DSML_PREFIX_RE.test(s)) return true
  if (/<\s*\/?\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:calls|invoke|parameter|function_calls)\b/i.test(s)) return true
  return false
}

/**
 * Parse one or more DeepSeek-1214 native DSML (`<｜DSML｜invoke name="bash">...`,
 * including double-pipe/spaced variants like `<｜｜DSML｜｜ invoke name="action">bash</｜｜DSML｜｜ parameter>`
 * or `< | | DSML | | invoke ...>`) or generic XML `<invoke name="bash">` tool calls.
 */
function parseDsmlToolCalls(txt) {
  const invokeRe =
    /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s+name=["']?([a-zA-Z0-9_-]+)["']?[^>]*>([\s\S]*?)<\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s*>/gi
  const results = []
  let invokeMatch
  while ((invokeMatch = invokeRe.exec(txt)) !== null) {
    let fnName = String(invokeMatch[1] || '').trim().toLowerCase()
    const body = invokeMatch[2] || ''
    // Handle DeepSeek-1214 mutated DSML: `<invoke name="action" string="true">bash</parameter>`
    if (fnName === 'action') {
      const lead = body.match(/^\s*([a-zA-Z0-9_-]+)\s*<\s*\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:parameter|invoke)\s*>/i)
      if (lead?.[1]) {
        fnName = lead[1].trim().toLowerCase()
      }
    }
    const params = {}
    const paramRe =
      /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?parameter\s+name=["']?([a-zA-Z0-9_-]+)["']?[^>]*>([\s\S]*?)<\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?parameter\s*>/gi
    let m
    while ((m = paramRe.exec(body)) !== null) {
      params[m[1]] = unescapeXmlEntities(m[2]).trim()
    }
    if (fnName === 'action' && typeof params.action === 'string' && params.action.trim()) {
      fnName = params.action.trim().toLowerCase()
    }
    if ((fnName === 'bash' || fnName === 'shell' || fnName === 'run_shell') && params.command) {
      const rawT = params.timeout_s ?? params.timeoutSec
      const timeoutSec =
        rawT === undefined || rawT === null || rawT === '' || String(rawT).trim().toLowerCase() === 'auto'
          ? null
          : Number(rawT) === 0
            ? 0
            : Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(Number(rawT) || 120)))
      results.push({
        action: 'bash',
        command: params.command,
        timeoutSec,
        label: typeof params.label === 'string' && params.label ? params.label.slice(0, 72) : ''
      })
    } else if (fnName === 'reply' && typeof params.content === 'string') {
      results.push({ action: 'reply', content: params.content })
    } else if (fnName === 'ask' && typeof params.question === 'string' && params.question.trim()) {
      let options = []
      if (typeof params.options === 'string' && params.options.trim()) {
        try {
          const parsedOpts = JSON.parse(params.options)
          if (Array.isArray(parsedOpts)) options = parsedOpts.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
        } catch {
          options = params.options.split(/\r?\n|\|/).map((x) => x.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean).slice(0, 6)
        }
      }
      results.push({
        action: 'ask',
        question: params.question.trim(),
        options,
        context: typeof params.context === 'string' ? params.context.trim().slice(0, 800) : ''
      })
    }
  }
  return results
}

function normalizeFreehandActionObject(obj) {
  if (!obj || typeof obj !== 'object') return null
  if (obj.action === 'bash' && typeof obj.command === 'string' && obj.command.trim()) {
    const rawT = obj.timeout_s ?? obj.timeoutSec
    const timeoutSec =
      rawT === undefined || rawT === null || rawT === '' || String(rawT).trim().toLowerCase() === 'auto'
        ? null
        : Number(rawT) === 0
          ? 0
          : Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(Number(rawT) || 120)))
    return {
      action: 'bash',
      command: obj.command.trim(),
      timeoutSec,
      label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    }
  }
  if (obj.action === 'reply' && typeof obj.content === 'string') {
    const rawProposals = Array.isArray(obj.memoryProposals)
      ? obj.memoryProposals
      : Array.isArray(obj.memory_proposals)
        ? obj.memory_proposals
        : null
    const memoryProposals = rawProposals
      ? rawProposals
          .filter((p) => p && typeof p === 'object' && typeof p.title === 'string' && typeof (p.body ?? p.content) === 'string')
          .slice(0, 6)
          .map((p) => ({
            ...(typeof p.destination === 'string' && p.destination.trim() ? { destination: p.destination.trim().slice(0, 16) } : {}),
            title: String(p.title || '').trim().slice(0, 120),
            body: String(p.body ?? p.content ?? '').trim().slice(0, 6000),
            type: typeof p.type === 'string' ? p.type.trim().slice(0, 24) : 'decision',
            privacy: typeof p.privacy === 'string' ? p.privacy.trim().slice(0, 16) : '',
            ...(typeof p.cue === 'string' && p.cue.trim() ? { cue: p.cue.trim().slice(0, 260) } : {}),
            ...(typeof p.evidence === 'string' && p.evidence.trim() ? { evidence: p.evidence.trim().slice(0, 500) } : {}),
            ...(typeof p.domain === 'string' && p.domain.trim() ? { domain: p.domain.trim().slice(0, 64) } : {}),
            ...(typeof p.skillName === 'string' && p.skillName.trim() ? { skillName: p.skillName.trim().slice(0, 64) } : {}),
            reason: typeof p.reason === 'string' ? p.reason.trim().slice(0, 220) : ''
          }))
          .filter((p) => p.title.length >= 2 && p.body.length >= 6)
      : []
    return {
      action: 'reply',
      content: obj.content.trim(),
      ...(memoryProposals.length > 0 ? { memoryProposals } : {})
    }
  }
  if (obj.action === 'ask' && typeof obj.question === 'string' && obj.question.trim()) {
    const options = Array.isArray(obj.options)
      ? obj.options.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
      : []
    return {
      action: 'ask',
      question: obj.question.trim(),
      options,
      context: typeof obj.context === 'string' ? obj.context.trim().slice(0, 800) : ''
    }
  }
  return null
}

/**
 * Extract all balanced top-level JSON objects from text (supports back-to-back NDJSON
 * tool calls, JSON arrays of objects, and multiple fenced ```json blocks).
 */
export function extractTopLevelJsonObjects(rawText) {
  const src = String(rawText || '')
  const objects = []
  let depth = 0
  let inString = false
  let escape = false
  let start = -1

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"' && depth > 0) {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          const slice = src.slice(start, i + 1)
          try {
            const parsed = JSON.parse(slice)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              objects.push(parsed)
            }
          } catch {
            // ignore malformed fragment and continue scanning
          }
          start = -1
        }
      }
    }
  }
  return objects
}

/**
 * Parse one or more Freehand step decisions (supports single JSON object, back-to-back NDJSON
 * multi-action calls, JSON arrays, DeepSeek DSML XML tool calls, and natural prose fallback).
 */
export function parseFreehandActions(rawText) {
  const txt = String(rawText || '').trim()
  if (!txt) return []

  // 1. DeepSeek-1214 native DSML / XML invoke tool calls
  if (txt.includes('DSML') || /<invoke\s+name=/i.test(txt)) {
    const dsmlCalls = parseDsmlToolCalls(txt)
    if (dsmlCalls.length > 0) return dsmlCalls
  }

  // 2. Balanced JSON objects (handles single object, back-to-back objects, JSON arrays, fenced blocks)
  const objs = extractTopLevelJsonObjects(txt)
  const actions = objs.map(normalizeFreehandActionObject).filter(Boolean)
  if (actions.length > 0) return actions

  // 2b. Unwrap {"action":"reply","content":"..."} when strict JSON.parse failed due to literal
  // unescaped newlines or max_tokens truncation (never leak raw protocol JSON to the user).
  if (/"action"\s*:\s*"reply"/.test(txt) && /"content"\s*:\s*"/.test(txt)) {
    const partial = extractPartialReplyStream(txt)
    if (partial?.phase === 'reply' && partial.content && partial.content.trim()) {
      return [{ action: 'reply', content: partial.content.trim() }]
    }
  }

  // 3. Natural prose fallback (never swallow malformed protocol JSON or leaked DSML/XML as a finished reply)
  if (
    !txt.startsWith('{') &&
    !txt.startsWith('[') &&
    !/"action"\s*:\s*"(?:bash|ask|reply)"/.test(txt) &&
    !looksLikeMalformedProtocolOutput(txt)
  ) {
    return [{ action: 'reply', content: txt }]
  }
  return []
}

/**
 * Parse a single Freehand step decision (backward-compatible wrapper around parseFreehandActions).
 */
export function parseFreehandAction(rawText) {
  const actions = parseFreehandActions(rawText)
  return actions.length > 0 ? actions[0] : null
}

const ORCH_PATH_MARKER = '__SA_ORCH_PATH__'

/**
 * Strip single/double quoted string bodies while keeping a single whitespace-free marker
 * (`__SA_ORCH_PATH__`) whenever the quoted literal mentions `$SA_MEMORY_FILE`, `$SA_SCRATCH_DIR`,
 * or `/.conductor/threads/` — so newlines, semicolons, or prose inside a quoted `sa-worker` prompt
 * can NEVER be split into fake shell verbs!
 */
function stripQuotedLiteralsForPolicy(cmd) {
  let out = ''
  let i = 0
  let unbalancedQuote = null
  const orchPathRe = /\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}|\/\.conductor\/threads\//
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === "'") {
      let inner = ''
      i += 1
      let closed = false
      while (i < cmd.length) {
        if (cmd[i] === "'") {
          closed = true
          i += 1
          break
        }
        inner += cmd[i]
        i += 1
      }
      if (!closed) unbalancedQuote = "'"
      out += orchPathRe.test(inner) ? `"${ORCH_PATH_MARKER}"` : "''"
    } else if (ch === '"') {
      let inner = ''
      i += 1
      let closed = false
      while (i < cmd.length) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) {
          inner += cmd[i + 1]
          i += 2
          continue
        }
        if (cmd[i] === '"') {
          closed = true
          i += 1
          break
        }
        inner += cmd[i]
        i += 1
      }
      if (!closed) unbalancedQuote = '"'
      out += orchPathRe.test(inner) ? `"${ORCH_PATH_MARKER}"` : '""'
    } else {
      out += ch
      i += 1
    }
  }
  return { skeleton: out, unbalancedQuote }
}

const DISPATCHER_VERBS = new Set(['sa-worker', 'sa-fleet', 'sa-mem', 'sa-verify', 'wait', 'true', 'false'])
const MEMORY_SCRATCH_VERBS = new Set(['cat', 'head', 'tail', 'wc', 'printf', 'echo', 'tee', 'rm', 'ls', 'sed', 'mkdir', 'stat', 'grep', 'rg', 'awk', 'sort', 'uniq', 'cut'])
const READONLY_SCRATCH_SEARCH_VERBS = new Set(['rg', 'grep', 'awk', 'sed'])
const PIPE_FILTER_VERBS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'grep', 'rg', 'cut', 'awk', 'sed', 'tr', 'cat'])

/**
 * Parse live worker identity & failover announcements emitted by `bin/sa-worker` on stderr.
 * Handles parenthesized agent labels like `智谱 GLM (ZCode)` and `MiniMax (原生)` cleanly.
 */
export function parseSaWorkerMetadata(rawText) {
  const txt = stripAnsi(String(rawText || ''))
  if (!txt) return null
  let agentId = null
  let agentLabel = null
  let vendor = null
  let execMode = null
  let effort = null
  let modelUsed = null
  let modelProvider = null
  let modelSource = null
  let modelIsDefault = false
  let contextPreset = null
  let failoverNote = null
  let failoverFromAgentId = null
  let failoverToAgentId = null
  let failoverToAgentLabel = null
  let failoverReason = null
  let savedOutputPath = null

  const lookupVendorForAgentId = (aid) => {
    const clean = String(aid || '').trim().toLowerCase()
    if (!clean) return null
    const hit = SUPER_AGENT_ROSTER.find(
      (a) =>
        String(a.id || '').toLowerCase() === clean ||
        String(a.orcaAgent || '').toLowerCase() === clean
    )
    return hit?.vendor || null
  }

  const agentRe = /\[sa-worker\]\s+agent=([^\s(]+)\s+\((.+)\)\s*$/gm
  let agentMatch = null
  let m
  while ((m = agentRe.exec(txt)) !== null) agentMatch = m
  if (agentMatch) {
    agentId = agentMatch[1].trim()
    const body = agentMatch[2].trim()
    // Split on `, key=value` boundaries so labels containing commas/parens stay intact
    const parts = body.split(/,\s*(?=[a-zA-Z]+=)/).map((s) => s.trim()).filter(Boolean)
    agentLabel = parts[0] || agentId
    for (const p of parts.slice(1)) {
      const kv = p.match(/^([a-zA-Z]+)=(.+)$/)
      if (!kv) continue
      const [, k, rawValue] = kv
      const v = rawValue.trim()
      if (k === 'vendor') vendor = v
      else if (k === 'mode') execMode = v
      else if (k === 'effort') effort = v
      else if (k === 'model') {
        modelUsed = v
        modelIsDefault = /[·•]默认$/u.test(v)
      } else if (k === 'provider') modelProvider = v
      else if (k === 'context') contextPreset = v
    }
  }
  const tailAfterAgent = agentMatch ? txt.slice(agentMatch.index) : txt
  const initModelMatch = tailAfterAgent.match(/模型已就绪:\s*([a-zA-Z0-9._:/-]+)/)
  if (initModelMatch && (!modelUsed || modelIsDefault)) {
    modelUsed = initModelMatch[1].trim()
    modelIsDefault = false
    modelSource = 'cli-init'
  }

  const failoverRe = /\[sa-worker\]\s+failover:\s*([^\n]+?)\s*->\s*([^\s(]+)\s+\((.+)\)\s*$/gm
  let failoverMatch = null
  let fm
  while ((fm = failoverRe.exec(txt)) !== null) failoverMatch = fm
  if (failoverMatch) {
    const rawFailPrefix = failoverMatch[1].trim()
    failoverToAgentId = failoverMatch[2].trim()
    failoverToAgentLabel = failoverMatch[3].trim()
    failoverNote = `${rawFailPrefix} → ${failoverToAgentLabel}`
    const fromM = rawFailPrefix.match(/^([a-zA-Z0-9._-]+)\s+failed(?:\s*\((.*)\))?$/i)
    if (fromM) {
      failoverFromAgentId = fromM[1].trim()
      failoverReason = (fromM[2] || '').trim()
    }
    // Reflect the failover target immediately if no newer post-failover `[sa-worker] agent=...` line arrived,
    // or if a stale duplicate `agent=<failed>` line appeared out of order.
    // Never keep the failed attempt's vendor/provider/model: the backup is a different vendor.
    const isStaleFailedAgentMatch = Boolean(
      agentMatch &&
        failoverFromAgentId &&
        String(agentId || '').trim().toLowerCase() === failoverFromAgentId.toLowerCase()
    )
    if (!agentMatch || agentMatch.index < failoverMatch.index || isStaleFailedAgentMatch) {
      agentId = failoverToAgentId
      agentLabel = failoverToAgentLabel
      vendor = lookupVendorForAgentId(failoverToAgentId)
      modelUsed = null
      modelProvider = null
      modelSource = null
      modelIsDefault = false
    }
  }

  // Runtime records are emitted only after the CLI/DSH session reports its actual model.
  // Accept the newest record only when it belongs to the current agent (not a pre-failover attempt).
  const runtimeRe = /\[sa-worker\]\s+runtime:\s*([^\r\n]+)/g
  let runtimeMatch = null
  let rm
  while ((rm = runtimeRe.exec(txt)) !== null) runtimeMatch = rm
  if (runtimeMatch && (!agentMatch || runtimeMatch.index > agentMatch.index) && (!failoverMatch || runtimeMatch.index > failoverMatch.index)) {
    const fields = Object.fromEntries(
      runtimeMatch[1].split(',').map((part) => part.trim().split(/=(.*)/s).slice(0, 2)).filter((pair) => pair.length === 2)
    )
    if (fields.model) {
      modelUsed = fields.model.trim()
      modelProvider = fields.provider?.trim() || null
      modelSource = fields.source?.trim() || 'runtime'
      modelIsDefault = false
    }
  }

  const savedMatch = txt.match(/\[sa-worker\]\s+saved_output=([^\r\n]+)/)
  if (savedMatch) savedOutputPath = savedMatch[1].trim()
  if (!agentId && !failoverNote && !modelUsed && !modelProvider && !savedOutputPath) return null
  return {
    agentId,
    agentLabel,
    vendor,
    execMode,
    effort,
    modelUsed,
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(modelIsDefault ? { modelIsDefault } : {}),
    ...(contextPreset ? { contextPreset } : {}),
    failoverNote,
    ...(failoverFromAgentId ? { failoverFromAgentId } : {}),
    ...(failoverToAgentId ? { failoverToAgentId } : {}),
    ...(failoverToAgentLabel ? { failoverToAgentLabel } : {}),
    ...(failoverReason ? { failoverReason } : {}),
    ...(savedOutputPath ? { savedOutputPath } : {})
  }
}

/**
 * BUG-07b: Structured Chinese/English review verdict parser.
 * Recognizes `VERDICT: APPROVE|CHANGES_REQUESTED|REJECT`, bold/standalone verdict tokens
 * (`**REQUEST_CHANGES**`, `**APPROVE**`, `**REJECT**`), and Chinese structured headings
 * (`总体结论` / `审阅结论` / `终审结论` + `通过` / `需修改` / `打回`).
 */
export function extractReviewVerdict(text) {
  const raw = String(text || '').trim()
  if (!raw) return 'unknown'
  const normalized = raw.replace(/[*`]+/g, '')

  // 1. Explicit `VERDICT:` / structured conclusion lines (prefer last occurrence if multiple appear)
  const explicitVerdictRe =
    /(?:\bVERDICT|总体结论|综合结论|审阅结论|终审结论|评审结论|复核结论|结论)\s*[:：\n\r\s]{1,12}(CHANGES_REQUESTED|REQUEST_CHANGES|REJECTED|REJECT|APPROVE_WITH_NITS|APPROVED|APPROVE|LGTM|PASSED|PASS|FAILED|FAIL)\b/gi
  let explicitMatch = null
  let em
  while ((em = explicitVerdictRe.exec(normalized)) !== null) explicitMatch = em
  if (explicitMatch?.[1]) {
    const tok = explicitMatch[1].toUpperCase()
    if (tok === 'REJECT' || tok === 'REJECTED') return 'rejected'
    if (tok === 'CHANGES_REQUESTED' || tok === 'REQUEST_CHANGES' || tok === 'FAIL' || tok === 'FAILED') {
      return 'changes_requested'
    }
    if (tok === 'APPROVE' || tok === 'APPROVED' || tok === 'APPROVE_WITH_NITS' || tok === 'LGTM' || tok === 'PASS' || tok === 'PASSED') {
      return 'approved'
    }
  }

  // 2. Bold or standalone verdict tokens (`**REQUEST_CHANGES**`, `**APPROVE**`, `**REJECT**`)
  const boldTokenRe = /\*\*\s*(CHANGES_REQUESTED|REQUEST_CHANGES|REJECTED|REJECT|APPROVE_WITH_NITS|APPROVED|APPROVE)\s*\*\*/gi
  let boldMatch = null
  let bm
  while ((bm = boldTokenRe.exec(raw)) !== null) boldMatch = bm
  if (boldMatch?.[1]) {
    const tok = boldMatch[1].toUpperCase()
    if (tok === 'REJECT' || tok === 'REJECTED') return 'rejected'
    if (tok === 'CHANGES_REQUESTED' || tok === 'REQUEST_CHANGES') return 'changes_requested'
    return 'approved'
  }
  if (/^\s*(REJECT|REJECTED)\s*[。.,!！]?\s*$/im.test(normalized)) return 'rejected'
  if (/^\s*(CHANGES_REQUESTED|REQUEST_CHANGES)\s*[。.,!！]?\s*$/im.test(normalized)) return 'changes_requested'
  if (/^\s*(APPROVE_WITH_NITS|APPROVE|APPROVED|LGTM)\s*[。.,!！]?\s*$/im.test(normalized)) return 'approved'

  // 3. Chinese structured verdict heading (`总体结论` / `审阅结论` / `评审结论` + `通过` / `需修改` / `打回`)
  const zhHeadingRe = /(?:^|\n)\s*(?:#{1,4}\s*)?(?:总体结论|综合结论|审阅结论|终审结论|评审结论|复核结论|审查结论|结论)\s*[:：\n\r]?([^\n]{0,120}(?:\n[^\n]{0,120})?)/gi
  let zhMatch = null
  let zm
  while ((zm = zhHeadingRe.exec(normalized)) !== null) zhMatch = zm
  if (zhMatch?.[1]) {
    const snippet = zhMatch[1]
    if (/(?:打回|驳回|拒绝合并|拒绝合入|不予通过|严禁合入)/.test(snippet)) return 'rejected'
    if (/(?:需修改|需要修改|需整改|需回炉|建议修改|有条件通过|暂不通过|未通过|不通过|存在阻塞)/.test(snippet)) {
      return 'changes_requested'
    }
    if (/(?:(?<![未不暂])通过|批准|建议合入|可合入|准予合入|验收通过|审阅通过|复核通过)/.test(snippet)) {
      return 'approved'
    }
  }

  // 4. Secondary fallback heuristics
  if (/(?:打回重写|驳回合并|拒绝合并|reject(?:ed)?\s+pr)/i.test(normalized)) return 'rejected'
  if (/(changes[_ ]+requested|request[_ ]+changes|blocking\s+issue|not\s+approved|需回炉|需修改|未通过|存在阻塞)/i.test(normalized)) {
    return 'changes_requested'
  }
  if (/(^|\s)(lgtm|approve_with_nits|approved)(\s|$|[.,!。])|(复核通过|验收通过|审查通过|审阅通过|全部测试通过)/i.test(normalized)) {
    return 'approved'
  }
  return 'unknown'
}

/**
 * DSH Worker Computer live trace parser (v11.0):
 * Converts headless CLI progress lines into concise structured trace steps
 * (`read` / `edit` / `bash` / `mcp` / `tool` / `test` / `meta` / `warn` / `verdict`),
 * filtering out 1-3 char token-fragment spam and stripping `[sa-worker:progress]` prefixes.
 */
export function extractStructuredTraceEvents(rawText, { maxEvents = 50 } = {}) {
  const txt = stripAnsi(String(rawText || ''))
  if (!txt) return []
  const events = []
  const seen = new Set()
  const isFragmentSpam = (s) => {
    const body = String(s || '').replace(/\s+/g, ' ').trim()
    if (!body || body.length < 4) return true
    // Pure punctuation/symbols/digits fragment
    if (/^[\d\s.,;:!?'"`~()[\]{}<>/\\|_+=-]{1,6}$/.test(body)) return true
    return false
  }
  const push = (kind, label, detail) => {
    const cleanDetail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (isFragmentSpam(cleanDetail)) return
    const key = `${kind}|${cleanDetail}`
    if (seen.has(key)) return
    seen.add(key)
    events.push({ kind, label, detail: cleanDetail, ts: Date.now() })
  }

  const classifyToolName = (toolName) => {
    const t = String(toolName || '').trim().toLowerCase()
    if (!t || t === 'tool') return { kind: 'tool', label: '工具' }
    if (/^(?:read|glob|grep|rg|search|find|ls|list|view|cat|fetch|web)/.test(t)) {
      return { kind: 'read', label: '读文件' }
    }
    if (/^(?:edit|write|patch|apply_patch|replace|create|multi_edit|notebook)/.test(t)) {
      return { kind: 'edit', label: '改代码' }
    }
    if (/^(?:bash|shell|exec|run|terminal|command|cmd)/.test(t)) {
      return { kind: 'bash', label: '终端' }
    }
    if (/^mcp/.test(t) || t.includes('mcp')) {
      return { kind: 'mcp', label: 'MCP' }
    }
    return { kind: 'tool', label: '工具' }
  }

  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^\[sa-worker:progress\]\s*/i, '').trim()
    if (!line || line.length < 4) continue
    if (/^思考中[:：]?\s*/.test(line)) {
      // Never pollute structured tool traces with streaming thinking fragments
      continue
    }
    if (/^\[sa-worker\]\s+failover:/i.test(line)) {
      push('warn', '换厂容灾', line.replace(/^\[sa-worker\]\s+failover:\s*/i, ''))
    } else if (/^\[sa-worker\]\s+cooldown:/i.test(line)) {
      push('warn', '厂商冷却', line.replace(/^\[sa-worker\]\s+cooldown:\s*/i, ''))
    } else if (/^\[sa-worker\]\s+runtime:/i.test(line)) {
      push('meta', '运行模型', line.replace(/^\[sa-worker\]\s+runtime:\s*/i, ''))
    } else if (/^\[sa-worker\]\s+agent=/i.test(line)) {
      push('meta', '已派发', line.replace(/^\[sa-worker\]\s+/i, ''))
    } else if (/^VERDICT:\s*(APPROVE|CHANGES_REQUESTED|REJECT)/i.test(line)) {
      push('verdict', '跨厂审阅', line)
    } else if (/^🔌\s*MCP\b/i.test(line)) {
      push('mcp', 'MCP', line.replace(/^🔌\s*MCP[:：\s]*/i, ''))
    } else if (/^⚡\s*Bash[:：\s]/i.test(line)) {
      push('bash', '终端', line.replace(/^⚡\s*Bash[:：\s]+/i, ''))
    } else if (/^📖\s*Read[:：\s]/i.test(line)) {
      push('read', '读文件', line.replace(/^📖\s*Read[:：\s]+/i, ''))
    } else if (/^✏️\s*Edit[:：\s]/i.test(line)) {
      push('edit', '改代码', line.replace(/^✏️\s*Edit[:：\s]+/i, ''))
    } else if (/^执行命令[:：\s]/i.test(line)) {
      push('bash', '终端', line.replace(/^执行命令[:：\s]+/i, ''))
    } else if (/^调用工具\s+([^\s:：]+)(?:[:：\s]+(.*))?$/i.test(line)) {
      const tm = line.match(/^调用工具\s+([^\s:：]+)(?:[:：\s]+(.*))?$/i)
      const toolName = tm?.[1] || ''
      const rest = (tm?.[2] || '').trim()
      if (toolName.toLowerCase() === 'tool' && !rest) continue
      const cls = classifyToolName(toolName)
      push(cls.kind, cls.label, rest ? `${toolName}: ${rest}` : toolName)
    } else if (/^调用\s+([^\s:：]+)\s*[:：]\s*(.+)$/i.test(line)) {
      const tm = line.match(/^调用\s+([^\s:：]+)\s*[:：]\s*(.+)$/i)
      const toolName = tm?.[1] || ''
      const rest = (tm?.[2] || '').trim()
      const cls = classifyToolName(toolName)
      push(cls.kind, cls.label, `${toolName}: ${rest}`)
    } else if (/^(?:📖|读取|读文件|Read\b|Glob\b|Grep\b|搜索|检索)[:：\s]/i.test(line)) {
      push('read', '读文件', line.replace(/^(?:📖|读取|读文件|Read|Glob|Grep|搜索|检索)[:：\s]+/i, ''))
    } else if (/^(?:✏️|✎|编辑|写入|修改|Edit\b|Write\b|Patch\b|apply_patch)[:：\s]/i.test(line)) {
      push('edit', '改代码', line.replace(/^(?:✏️|✎|编辑|写入|修改|Edit|Write|Patch|apply_patch)[:：\s]+/i, ''))
    } else if (/^(?:⚡|💻|执行|运行|Bash\b|Shell\b|\$)\s+/i.test(line)) {
      push('bash', '终端', line.replace(/^(?:⚡|💻|执行|运行|Bash|Shell|\$)[:：\s]+/i, ''))
    } else if (/ℹ\s+pass\s+[1-9]\d*|(?:\b[1-9]\d*\s+passed\b)|(?:^ok\s+\S+\s+\d)/i.test(line)) {
      push('test', '测试通过', line)
    }
    if (events.length >= maxEvents) break
  }
  return events
}

const SA_WORKER_VALUE_FLAGS = new Set([
  '--agent', '-a', '--role', '-r', '--mode', '--effort', '--tier',
  '--model', '-m', '--context', '--exclude-vendor', '-x',
  '--cwd', '-C', '--timeout', '-t', '--idle-timeout', '--prompt-file', '-f',
  '--output-file', '-o'
])
const SA_WORKER_BOOL_FLAGS = new Set(['--with-memory', '--list', '-l', '--help', '-h'])

function stripShellTokenQuotes(tok) {
  const s = String(tok || '')
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1)
  }
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    return s.slice(1, -1).replace(/\\(["\\$`])/g, '$1')
  }
  return s
}

/**
 * Scan ONLY the leading CLI flags before the positional/quoted prompt argument of a
 * standalone `sa-worker ...` invocation so flags mentioned inside prompt prose (e.g.
 * `python -m pytest` or `git commit -m ...`) are NEVER misread as `sa-worker` options.
 */
function scanSaWorkerLeadingTokens(raw) {
  let i = raw.indexOf('sa-worker') + 'sa-worker'.length
  const flags = []

  const readToken = (str, start) => {
    let idx = start
    while (idx < str.length && /\s/.test(str[idx])) idx += 1
    if (idx >= str.length) return null
    const tokStart = idx
    const ch = str[idx]
    if (ch === '"' || ch === "'") {
      const quote = ch
      idx += 1
      while (idx < str.length && str[idx] !== quote) {
        if (quote === '"' && str[idx] === '\\' && idx + 1 < str.length) idx += 2
        else idx += 1
      }
      if (idx < str.length) idx += 1
      return { token: str.slice(tokStart, idx), next: idx, quoted: true, start: tokStart }
    }
    while (idx < str.length && !/\s/.test(str[idx])) idx += 1
    return { token: str.slice(tokStart, idx), next: idx, quoted: false, start: tokStart }
  }

  let tailStart = raw.length
  while (i < raw.length) {
    const t = readToken(raw, i)
    if (!t) break
    if (t.token === '--') {
      tailStart = t.start
      break
    }
    if (!t.quoted && SA_WORKER_VALUE_FLAGS.has(t.token)) {
      const val = readToken(raw, t.next)
      if (!val) {
        tailStart = t.start
        break
      }
      flags.push([t.token, val.token])
      i = val.next
      continue
    }
    if (!t.quoted && SA_WORKER_BOOL_FLAGS.has(t.token)) {
      flags.push([t.token, null])
      i = t.next
      continue
    }
    // Support `--flag=value` syntax in leading position
    if (!t.quoted && t.token.startsWith('--') && t.token.includes('=')) {
      const eq = t.token.indexOf('=')
      const k = t.token.slice(0, eq)
      const v = t.token.slice(eq + 1)
      if (SA_WORKER_VALUE_FLAGS.has(k)) {
        flags.push([k, v])
        i = t.next
        continue
      }
    }
    tailStart = t.start
    break
  }

  return { flags, tailStart }
}

/**
 * True when `command` is a pure metadata/help invocation of `sa-worker`
 * (`--help`, `-h`, `--list`), which must run synchronously as a shell command
 * rather than being routed through the Decision Model or launched as an async worker job.
 */
export function isSaWorkerMetaCommand(command) {
  const raw = String(command || '').trim()
  if (!/^\s*sa-worker(?:\s|$)/.test(raw)) return false
  const { flags } = scanSaWorkerLeadingTokens(raw)
  return flags.some(([k]) => k === '--list' || k === '--help' || k === '-h')
}

/**
 * Parse a `sa-worker ...` shell command into structured options + preserved prompt tail
 * so the Pre-Dispatch Confirmation Card can display and rewrite agent/model/mode/effort/context
 * safely without corrupting quoted prompts.
 */
export function parseSaWorkerCommandSpec(command) {
  const raw = String(command || '').trim()
  if (!/(?:^|[\s({]|&&|\|\||;)sa-worker(?:\s|$)/.test(raw)) return null
  // Only rewrite simple standalone sa-worker invocations (skip compound pipelines/subshells & meta/help flags)
  if (isSaWorkerMetaCommand(raw)) return null
  if (!/^\s*sa-worker\s+/.test(raw)) return null

  const { flags, tailStart } = scanSaWorkerLeadingTokens(raw)
  const getFlagVal = (...names) => {
    for (let idx = flags.length - 1; idx >= 0; idx -= 1) {
      const [k, v] = flags[idx]
      if (names.includes(k) && v !== null) {
        const clean = stripShellTokenQuotes(v).trim()
        if (clean) return clean
      }
    }
    return null
  }

  const role = (getFlagVal('--role', '-r') || 'implement').toLowerCase()
  const agent = getFlagVal('--agent', '-a') || 'auto'
  const mode = getFlagVal('--mode') || null
  const effort = getFlagVal('--effort') || null
  const tier = getFlagVal('--tier') || null
  const model = getFlagVal('--model', '-m') || null
  const context = getFlagVal('--context') || null
  const outputFile = getFlagVal('--output-file', '-o') || null
  const excludeVendors = []
  const seenExcluded = new Set()
  for (const [k, v] of flags) {
    if ((k === '--exclude-vendor' || k === '-x') && v !== null) {
      const clean = stripShellTokenQuotes(v).trim()
      for (const part of clean.split(/[,;\s]+/)) {
        const norm = part.trim().toLowerCase()
        if (norm && !seenExcluded.has(norm)) {
          seenExcluded.add(norm)
          excludeVendors.push(norm)
        }
      }
    }
  }
  const excludeVendor = excludeVendors.length > 0 ? excludeVendors.join(',') : null

  // Extract a readable brief preview from the prompt tail (never from flags)
  const tail = raw.slice(tailStart).replace(/^--\s+/, '').trim()
  let briefPreview = ''
  const dq = tail.match(/^"((?:[^"\\]|\\.)*)"/)
  const sq = tail.match(/^'([^']*)'/)
  if (dq) {
    briefPreview = dq[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim().slice(0, 140)
  } else if (sq) {
    briefPreview = sq[1].replace(/\s+/g, ' ').trim().slice(0, 140)
  } else if (tail) {
    briefPreview = tail.replace(/\s+/g, ' ').trim().slice(0, 140)
  }

  return {
    role,
    agent,
    mode,
    effort,
    tier,
    model,
    context,
    outputFile,
    excludeVendor,
    excludeVendors,
    briefPreview
  }
}

/**
 * Safely rewrite `--agent`, `--model`, `--mode`, `--effort`, `--context` flags on a
 * standalone `sa-worker ...` command while leaving its prompt payload untouched.
 */
export function rewriteSaWorkerCommand(command, overrides = {}) {
  const raw = String(command || '').trim()
  if (!/^\s*sa-worker\s+/.test(raw)) return raw

  const { flags, tailStart } = scanSaWorkerLeadingTokens(raw)

  const dropKeys = new Set()
  const additions = []
  const applyFlag = (longFlag, shortFlag, value, { allowAuto = false } = {}) => {
    if (value === undefined || value === null) return
    dropKeys.add(longFlag)
    if (shortFlag) dropKeys.add(shortFlag)
    const v = String(value).trim()
    if (!v || (!allowAuto && v === 'auto')) return
    additions.push([longFlag, v])
  }

  if (overrides.agentId !== undefined) applyFlag('--agent', '-a', overrides.agentId, { allowAuto: true })
  if (overrides.model !== undefined) {
    applyFlag('--model', '-m', overrides.model)
    if (String(overrides.model || '').trim()) dropKeys.add('--tier')
  }
  if (overrides.mode !== undefined) applyFlag('--mode', null, overrides.mode)
  if (overrides.effort !== undefined) applyFlag('--effort', null, overrides.effort)
  if (overrides.context !== undefined) applyFlag('--context', null, overrides.context)

  if (Array.isArray(overrides.excludeVendors) && overrides.excludeVendors.length > 0) {
    const existingExcluded = new Set()
    for (const [k, v] of flags) {
      if ((k === '--exclude-vendor' || k === '-x') && v !== null) {
        const clean = stripShellTokenQuotes(v).trim()
        for (const part of clean.split(/[,;\s]+/)) {
          const norm = part.trim().toLowerCase()
          if (norm) existingExcluded.add(norm)
        }
      }
    }
    for (const rawEx of overrides.excludeVendors) {
      for (const part of String(rawEx || '').split(/[,;\s]+/)) {
        const norm = part.trim().toLowerCase()
        if (norm && !existingExcluded.has(norm)) {
          existingExcluded.add(norm)
          additions.push(['--exclude-vendor', norm])
        }
      }
    }
  }

  const kept = flags.filter(([k]) => !dropKeys.has(k))
  const finalFlags = [...kept, ...additions]
    .map(([k, v]) => {
      if (v === null) return k
      const safe = String(v).trim()
      const alreadySingleQuoted = /^'[^']*'$/.test(safe)
      const alreadySafeDoubleQuoted = /^"[^"`\\]*(?:\\.[^"`\\]*)*"$/.test(safe) && !/\$\(/.test(safe)
      const safeEnvPath =
        /^\$(?:SA_(?:SCRATCH_DIR|MEMORY_FILE|ROSTER_JSON)|\{SA_(?:SCRATCH_DIR|MEMORY_FILE|ROSTER_JSON)\})(?:\/[a-zA-Z0-9._-]+)*$/.test(
          safe
        )
      const quoted =
        alreadySingleQuoted || alreadySafeDoubleQuoted
          ? safe
          : safeEnvPath
            ? `"${safe}"`
            : /^[a-zA-Z0-9._:/-]+$/.test(safe)
              ? safe
              : `'${safe.replace(/'/g, `'\\''`)}'`
      return `${k} ${quoted}`
    })
    .join(' ')
  const tail = raw.slice(tailStart).trim()
  return ['sa-worker', finalFlags, tail].filter(Boolean).join(' ')
}

/**
 * Compute mutually-exclusive DSH Super-Agent Ticket Stage (docs/003-execution.md):
 * Priority top-down (first match wins):
 *   1. needs_answer  (person / answer)   — waiting on one concrete human decision
 *   2. needs_review  (person / review)   — deliverable/diff ready for human review
 *   3. blocked       (person / blocked)  — error or cancelled turn awaiting retry/input
 *   4. working       (working)           — router thinking or specialist worker running
 *   5. idle          (idle)              — completed turn, ready for follow-up
 *   6. empty         (empty)             — fresh ticket with no messages yet
 */
export function computeTicketStage(thread, { isRunning = false, runningJobCount = 0 } = {}) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  if (msgs.length === 0) {
    return {
      code: 'empty',
      group: 'empty',
      label: '新工单',
      tone: 'neutral',
      actionHint: '',
      activeAgentId: null,
      activeAgentLabel: null,
      activeAgentVendor: null
    }
  }
  const lastAsst = [...msgs].reverse().find((m) => m?.role === 'assistant') || null
  const delegations = Array.isArray(lastAsst?.delegations) ? lastAsst.delegations : []
  const workingDelegation = [...delegations].reverse().find((d) => d?.status === 'working') || delegations.at(-1) || null
  const agentInfo = {
    activeAgentId: workingDelegation?.agentId || null,
    activeAgentLabel: workingDelegation?.agentLabel || null,
    activeAgentVendor: workingDelegation?.vendor || null
  }
  const bgCount = Math.max(0, Number(runningJobCount || 0))
  // Scan backward so an async-wakeup report appended after an unanswered decision card never masks `needs_answer`
  const pendingDispatchMsg =
    [...msgs]
      .reverse()
      .find(
        (m) =>
          m?.role === 'assistant' &&
          (m.status === 'awaiting_dispatch' ||
            (m.dispatchApproval && !m.dispatchApproval.resolvedAt && (!m.dispatchApproval.status || m.dispatchApproval.status === 'pending')))
      ) || null
  const pendingAttentionMsg =
    [...msgs]
      .reverse()
      .find(
        (m) =>
          m?.role === 'assistant' &&
          (m.status === 'awaiting_answer' || (m.attention && !m.attention.answeredAt))
      ) || null
  const awaitingDispatch = Boolean(pendingDispatchMsg)
  const awaitingAnswer = Boolean(pendingAttentionMsg)

  if (awaitingDispatch) {
    const firstPending = Array.isArray(pendingDispatchMsg?.dispatchApproval?.items)
      ? pendingDispatchMsg.dispatchApproval.items[0] || null
      : null
    const pendingAgentInfo = firstPending
      ? {
          activeAgentId: firstPending.agentId || agentInfo.activeAgentId,
          activeAgentLabel: firstPending.agentLabel || firstPending.agentId || agentInfo.activeAgentLabel,
          activeAgentVendor: firstPending.vendor || agentInfo.activeAgentVendor
        }
      : agentInfo
    return {
      code: 'needs_answer',
      group: 'person',
      label: '待确认配队',
      tone: 'danger',
      actionHint: '核对预选模型、思考强度与上下文后确认派发',
      ...pendingAgentInfo
    }
  }

  if (awaitingAnswer) {
    return {
      code: 'needs_answer',
      group: 'person',
      label: '需你拍板',
      tone: 'danger',
      actionHint: pendingAttentionMsg?.attention?.question || '等待你做决策',
      ...agentInfo
    }
  }

  if (isRunning || bgCount > 0 || ['thinking', 'delegating', 'synthesizing'].includes(lastAsst?.status)) {
    const label =
      !isRunning && bgCount > 0
        ? `后台 ${bgCount} 任务运行中`
        : lastAsst?.status === 'delegating' && agentInfo.activeAgentLabel && agentInfo.activeAgentId !== 'sa-worker'
          ? `${agentInfo.activeAgentLabel} 执行中`
          : lastAsst?.status === 'synthesizing'
            ? '整理汇报中'
            : '调度中'
    return {
      code: 'working',
      group: 'working',
      label,
      tone: 'accent',
      actionHint: bgCount > 0 ? `${bgCount} 个后台 Worker 并行推进中` : '后台静默推进中',
      ...agentInfo
    }
  }

  if (lastAsst?.status === 'cancelled') {
    return {
      code: 'idle',
      group: 'idle',
      label: '已停止',
      tone: 'neutral',
      actionHint: '已手动停止，可继续追问或重跑',
      ...agentInfo
    }
  }

  if (lastAsst?.status === 'error') {
    if (lastAsst.reviewedAt) {
      return {
        code: 'idle',
        group: 'idle',
        label: '已忽略异常',
        tone: 'neutral',
        actionHint: '异常提醒已确认，可继续追问或重试',
        ...agentInfo
      }
    }
    return {
      code: 'blocked',
      group: 'person',
      label: '阻塞 · 失败',
      tone: 'danger',
      actionHint: lastAsst.error || '需要重试或补充指令',
      ...agentInfo
    }
  }

  const hasReviewableOutput = Boolean(
    lastAsst?.status === 'done' &&
    !lastAsst?.reviewedAt &&
    (lastAsst?.diffStat || delegations.some((d) => d?.reviewVerdict))
  )
  if (hasReviewableOutput) {
    return {
      code: 'needs_review',
      group: 'person',
      label: '待你审阅',
      tone: 'warn',
      actionHint: lastAsst?.diffStat ? '工作区有新改动待查看 Diff' : '跨厂审阅已完成，待确认',
      ...agentInfo
    }
  }

  return {
    code: 'idle',
    group: 'idle',
    label: '等待追问',
    tone: 'ok',
    actionHint: '本轮已交付',
    ...agentInfo
  }
}

/**
 * Incrementally extract readable reply text from a partially streamed JSON envelope
 * `{"action":"reply","content":"...` or plain prose so the UI can stream tokens live.
 */
function decodePartialJsonString(trimmed, startQuote) {
  let out = ''
  let i = startQuote + 1
  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) break
      const nxt = trimmed[i + 1]
      if (nxt === 'n') {
        out += '\n'
        i += 2
      } else if (nxt === 'r') {
        out += '\r'
        i += 2
      } else if (nxt === 't') {
        out += '\t'
        i += 2
      } else if (nxt === '"' || nxt === '\\' || nxt === '/') {
        out += nxt
        i += 2
      } else if (nxt === 'u') {
        // Never swallow an incomplete \uXXXX escape split across SSE chunks
        if (i + 5 >= trimmed.length) break
        const hex = trimmed.slice(i + 2, i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 6
        } else {
          i += 2
        }
      } else {
        out += nxt
        i += 2
      }
    } else if (ch === '"') {
      break
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

export function extractPartialReplyStream(rawAccum) {
  const s = String(rawAccum || '')
  const trimmed = s.trimStart()
  if (!trimmed) return { phase: 'thinking', content: '' }

  // Suppress any raw DSML / XML tool-call markup anywhere in the stream (even after prose prefix)
  const dsmlIdx = trimmed.search(
    /<\s*\/?\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:calls|invoke|parameter|function_calls)\b|(?:[｜|]\s*)+DSML(?:\s*[｜|])+/i
  )
  if (dsmlIdx >= 0) {
    const tail = trimmed.slice(dsmlIdx)
    const isBashInvoke = /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s+name=["']?(?:bash|shell|run_shell|action)["']?/i.test(tail)
    return { phase: isBashInvoke ? 'planning_bash' : 'thinking', content: '' }
  }
  const partialDsmlIdx = trimmed.search(/<\s*(?:[｜|]+\s*(?:D(?:S(?:M(?:L)?)?)?)?|(?:\/?\s*)?(?:invoke|calls|function_calls)\b)/i)
  if (partialDsmlIdx >= 0) {
    const safePrefix = trimmed.slice(0, partialDsmlIdx).trimEnd()
    return safePrefix ? { phase: 'reply', content: safePrefix } : { phase: 'thinking', content: '' }
  }

  // Distinguish fenced JSON protocol envelope (```json\n{...) from normal Markdown code-block replies (```ts\n...)
  const looksLikeJsonFence =
    /^```(?:json)?\s*$/i.test(trimmed) ||
    /^```(?:json)?\s*\n\s*\{/i.test(trimmed) ||
    /^```(?:json)?\s*\{/i.test(trimmed)
  const looksLikeProtocolEnvelope = trimmed.startsWith('{') || looksLikeJsonFence

  // If model is emitting raw prose or a non-JSON Markdown reply, stream directly
  if (!looksLikeProtocolEnvelope && !trimmed.startsWith('<')) {
    return { phase: 'reply', content: trimmed }
  }

  // Detect action type inside JSON/fenced JSON
  const actionMatch = trimmed.match(/"action"\s*:\s*"([a-zA-Z]+)"/)
  const action = actionMatch ? actionMatch[1] : null
  if (action === 'bash') {
    const labelMatch = trimmed.match(/"label"\s*:\s*"((?:[^"\\]|\\.)*)"/)
    let label = ''
    if (labelMatch) {
      try { label = JSON.parse(`"${labelMatch[1]}"`) } catch { label = labelMatch[1] }
    }
    return { phase: 'planning_bash', content: label }
  }
  if (action === 'ask') {
    const qIdx = trimmed.search(/"question"\s*:\s*"/)
    if (qIdx >= 0) {
      const startQuote = trimmed.indexOf('"', trimmed.indexOf(':', qIdx))
      if (startQuote >= 0) {
        return { phase: 'asking', content: decodePartialJsonString(trimmed, startQuote) }
      }
    }
    return { phase: 'thinking', content: '' }
  }
  // Support both {"action":"reply","content":"..."} and key-reordered {"content":"...","action":"reply"}
  if (action === 'reply' || (!action && /"content"\s*:\s*"/.test(trimmed) && !/"command"\s*:/.test(trimmed))) {
    const contentIdx = trimmed.search(/"content"\s*:\s*"/)
    if (contentIdx >= 0) {
      const startQuote = trimmed.indexOf('"', trimmed.indexOf(':', contentIdx))
      if (startQuote >= 0) {
        const out = decodePartialJsonString(trimmed, startQuote)
        if (out) return { phase: 'reply', content: out }
      }
    }
  }
  return { phase: 'thinking', content: '' }
}

/**
 * Pure-Dispatcher Guardrail (v4.6.3):
 * Super-Agent is strictly an orchestrator — it must delegate repo reading/coding/testing
 * to specialist workers via `sa-worker` (or remote machines via `sa-fleet`) and only touch
 * its own `$SA_MEMORY_FILE` / `$SA_SCRATCH_DIR` directly.
 */
export function validateDispatcherCommand(command, { memoryFile = '', scratchDir = '' } = {}) {
  const raw = String(command || '').trim()
  if (!raw) return { ok: false, reason: '命令不能为空' }

  const targetsOrchestratorFile = (text) => {
    if (text.includes(ORCH_PATH_MARKER)) return true
    if (/\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}/.test(text)) {
      return true
    }
    if (memoryFile && text.includes(memoryFile)) return true
    if (scratchDir && text.includes(scratchDir)) return true
    if (/\/\.conductor\/threads\//.test(text)) return true
    return false
  }

  // Allow pure heredoc writing directly into $SA_MEMORY_FILE / $SA_SCRATCH_DIR,
  // rejecting chained commands on the opening line or after the closing heredoc delimiter.
  const allLines = raw.split(/\r?\n/)
  const firstLine = allLines[0].trim()
  if (
    /^(?:cat|tee)\s+(?:<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?\s*>>?|>>?\s*)/.test(firstLine) &&
    targetsOrchestratorFile(firstLine) &&
    !firstLine.includes('..') &&
    !/&&|\|\||[;|`]|\$\(/.test(firstLine)
  ) {
    const heredocMatch = firstLine.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/)
    if (heredocMatch) {
      const stripTabs = heredocMatch[1] === '-'
      const delim = heredocMatch[3]
      let closeIdx = -1
      for (let li = 1; li < allLines.length; li += 1) {
        const candidate = stripTabs ? allLines[li].replace(/^\t+/, '') : allLines[li]
        if (candidate === delim) {
          closeIdx = li
          break
        }
      }
      if (closeIdx >= 0) {
        const trailing = allLines.slice(closeIdx + 1).join('\n').trim()
        if (!trailing) return { ok: true }
        // Validate any commands chained after the heredoc terminator through the full policy
        return validateDispatcherCommand(trailing, { memoryFile, scratchDir })
      }
    } else if (allLines.length === 1) {
      return { ok: true }
    }
  }

  const { skeleton, unbalancedQuote } = stripQuotedLiteralsForPolicy(raw)
  if (unbalancedQuote && /(?:^|\s)sa-worker(?:\s|$)/.test(skeleton)) {
    return {
      ok: false,
      blockedVerb: 'syntax',
      reason: `\`sa-worker\` 命令存在未闭合的引号（${unbalancedQuote}），请检查并补齐引号后再派发；如需并行派发多个 worker，请输出多行独立 JSON action（不要把多条 sa-worker 拼进同一条 bash）。`
    }
  }

  // Tokenize compound statements preserving whether a segment follows a pipe `|`
  const sepRe = /(&&|\|\||;|\||\n|(?<![><&])&(?![>&]))/g
  const parts = skeleton.split(sepRe)
  const segments = []
  let prevSep = ''
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 2 === 1) {
      prevSep = parts[i]
      continue
    }
    const cleanSeg = parts[i].replace(/^[({\s]+|[)}\s]+$/g, '').trim()
    if (cleanSeg) segments.push({ seg: cleanSeg, afterPipe: prevSep === '|' })
  }

  if (segments.length === 0) return { ok: false, reason: '命令不能为空' }

  // Guardrail: reject packing 2+ `sa-worker` calls inside a single sequential/newline bash string
  // (explicit `... & ... & wait` background dispatch remains supported for backwards compat)
  const isExplicitBgSubshell =
    /(?:^|[\s;(&])wait(?:\s|$|[;)])/.test(skeleton) && /(?<![><&])&(?![>&])/.test(skeleton)
  let saWorkerCount = 0
  let inScratchDir = false
  let prevSegAllowed = false

  for (const { seg, afterPipe } of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean)
    let idx = 0
    while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || /^[({]+$/.test(tokens[idx]))) {
      idx += 1
    }
    const verbRaw = (tokens[idx] || '').replace(/^[({]+|[)}]+$/g, '')
    const verb = path.basename(verbRaw)
    if (!verb) continue

    if (verb === 'sa-worker') {
      saWorkerCount += 1
      if (saWorkerCount > 1 && !isExplicitBgSubshell) {
        return {
          ok: false,
          blockedVerb: 'sa-worker-multi',
          reason: '禁止把多条 `sa-worker` 拼进同一条 bash 命令里（易触发引号错位和调度失真）。如需并行多开，请按协议输出多行独立 JSON（每行一个 `{"action":"bash","command":"sa-worker ..."}`），系统会自动并行调度与隔离。'
        }
      }
      prevSegAllowed = true
      continue
    }

    if (DISPATCHER_VERBS.has(verb)) {
      prevSegAllowed = true
      continue
    }

    // Allow `cd "$SA_SCRATCH_DIR"` so subsequent scratch checks (`ls`, `wc -l`, `head`) stay local & fast
    if (verb === 'cd' && targetsOrchestratorFile(seg) && !seg.includes('..')) {
      inScratchDir = true
      prevSegAllowed = true
      continue
    }

    // Pure stdout echo/printf (no file reads, optional redirect ONLY to memory/scratch)
    if (verb === 'echo' || verb === 'printf') {
      const hasRedirect = /[<>]/.test(seg)
      if (!hasRedirect || (targetsOrchestratorFile(seg) && !seg.includes('..'))) {
        prevSegAllowed = true
        continue
      }
    }

    // Pure pipeline filter on the right side of an already-allowed scratch/memory command (e.g. `ls $SA_SCRATCH_DIR | head -30`)
    if (afterPipe && prevSegAllowed && PIPE_FILTER_VERBS.has(verb) && !seg.includes('..')) {
      const hasAbsOutside = /(?:^|\s)\/(?!dev\/null\b)/.test(seg) && !targetsOrchestratorFile(seg)
      if (!hasAbsOutside) {
        prevSegAllowed = true
        continue
      }
    }

    // Memory / scratch log inspection/maintenance ONLY (explicit path OR already cd'd into scratch dir)
    if (MEMORY_SCRATCH_VERBS.has(verb) && !seg.includes('..')) {
      const targetsScratch = targetsOrchestratorFile(seg)
      const safeRelativeInScratch = inScratchDir && !/(?:^|\s)(?:\/|~\/)/.test(seg)
      if (targetsScratch || safeRelativeInScratch) {
        // BUG-09: Enforce strict read-only & path-boundary guard for rg/grep/awk/sed
        if (READONLY_SCRATCH_SEARCH_VERBS.has(verb)) {
          const hasUnsafePathArg = (() => {
            // Reject any `..` anywhere in the raw command for these verbs
            if (raw.includes('..')) return true
            // Reject external absolute or home paths in tokens (other than orchestrator paths or /dev/null)
            for (let ti = idx + 1; ti < tokens.length; ti += 1) {
              const tok = tokens[ti]
              if (!tok || tok.startsWith('-')) continue
              if (tok === `""` || tok === `''` || tok === `"${ORCH_PATH_MARKER}"`) continue
              if (targetsOrchestratorFile(tok)) continue
              if (/^\/dev\/null$/.test(tok)) continue
              if (/^(?:\/|~\/)/.test(tok)) return true
              // Outside `cd $SA_SCRATCH_DIR`, reject relative file/dir paths like `src/app.js`
              if (!inScratchDir && /[\\/]/.test(tok)) return true
            }
            return false
          })()
          const hasMutatingFlag =
            (verb === 'sed' && (/(?:^|\s)-(?:[a-zA-Z]*i|--in-place\b)/.test(seg) || /[>]/.test(seg))) ||
            (verb === 'awk' &&
              (/[>]/.test(seg) ||
                /\bawk\b[^;\n|]*?(?:>|>>|\bsystem\s*\(|\bgetline\b)/i.test(raw)))
          if (!hasUnsafePathArg && !hasMutatingFlag) {
            prevSegAllowed = true
            continue
          }
        } else {
          prevSegAllowed = true
          continue
        }
      }
    }

    if (saWorkerCount >= 1 && (/[^\x00-\x7F]/.test(verb) || /[：。，！？]/.test(verb))) {
      return {
        ok: false,
        blockedVerb: 'syntax',
        reason: `\`sa-worker\` 的 prompt 参数疑似包含未转义的英文双引号，导致引号提前闭合并在「${verb.slice(0, 18)}」处被 shell 误拆成独立命令。请避免在双引号内直接使用未转义的 \`"\`（改用中文引号「」/单引号，或先写入 \`$SA_SCRATCH_DIR/prompt.md\` 再传 \`--prompt-file\`）。`
      }
    }

    return {
      ok: false,
      blockedVerb: verb,
      reason: `Super-Agent 是纯调度者，禁止直接运行 \`${verb}\` 读取或修改代码仓库。请通过 \`sa-worker --agent auto --role research|architect|implement|review|debug "<任务要求>"\` 派发给专业 Agent 执行（或通过 \`sa-fleet\` 派发给远端机队主机）。`
    }
  }

  return { ok: true }
}

/**
 * Extract a concise semantic Chinese/English title (<= 26 chars) from a `sa-worker` command's
 * prompt payload when the Brain omitted `"label"`, replacing generic `静默派发 sa-worker (codex)`.
 */
export function extractSaWorkerSemanticTitle(command) {
  const raw = String(command || '').trim()
  if (!/(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-worker(?:\s|$)/.test(raw)) return ''
  try {
    const { tailStart } = scanSaWorkerLeadingTokens(raw)
    let body = stripShellTokenQuotes(raw.slice(tailStart).trim()).trim()
    if (!body) return ''
    // Pick the first substantive sentence/line, stripping markdown/boilerplate prefixes
    const firstLine =
      body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0) || ''
    let clean = firstLine
      .replace(/^#+\s*/, '')
      .replace(/^(?:只做一件事|任务|目标|需求|背景|请帮我|请你|请先|请|你现在|现在|严格只读|只读|注意)[：:\s，,]+/u, '')
      .replace(/^(?:只做一件事|任务|目标|请)[：:\s，,]+/u, '')
      .replace(/\[只读[^\]]*\]\s*/g, '')
      .replace(/`([^`]{1,36})`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
    // Stop at first sentence boundary if long
    const sentMatch = clean.match(/^(.{6,28}?)[。！？；;.\n]/)
    if (sentMatch) clean = sentMatch[1].trim()
    if (clean.length > 26) clean = `${clean.slice(0, 25)}…`
    return clean.length >= 4 ? clean : ''
  } catch {
    return ''
  }
}

/**
 * Derive a crisp 1-line UI label and icon kind from a bash command.
 */
export function classifyBashStep(command, explicitLabel = '') {
  const cmd = String(command || '').trim()
  const isWorkerMeta = isSaWorkerMetaCommand(cmd)
  const isWorker = !isWorkerMeta && /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-worker(?:\s|$)/.test(cmd)
  const isFleet = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-fleet(?:\s|$)/.test(cmd)
  const isMem = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-mem(?:\s|$)/.test(cmd)
  if (isMem) {
    const subMatch = cmd.match(/sa-mem\s+([a-z]+)/i)
    const sub = subMatch ? subMatch[1].toLowerCase() : 'search'
    const fallbackTitle =
      sub === 'show'
        ? '读取 memfw 长期记忆全文'
        : sub === 'handoff'
          ? '拉取跨 App 会话交接包'
          : sub === 'propose'
            ? '暂存 memfw 记忆提案'
            : '检索 memfw 长期记忆'
    return {
      isWorker: false,
      isFleet: false,
      isMem: true,
      title: explicitLabel || fallbackTitle,
      agentLabel: 'memfw'
    }
  }
  if (isFleet) {
    const hostsMatch = cmd.match(/--hosts\s+([a-zA-Z0-9._,-]+)/)
    const hostMatch = cmd.match(/--host\s+([a-zA-Z0-9._-]+)/)
    const isEgo = /(?:^|\s)--ego(?:\s|$)/.test(cmd)
    const isList = /(?:^|\s)--list(?:\s|$)/.test(cmd)
    const target = hostsMatch ? hostsMatch[1] : hostMatch ? hostMatch[1] : ''
    const agentLabel = isList
      ? 'sa-fleet'
      : isEgo
        ? `机队 Ego${target ? ` · ${target}` : ''}`
        : `机队${target ? ` · ${target}` : ''}`
    if (explicitLabel) {
      return { isWorker: false, isFleet: true, title: explicitLabel, agentLabel }
    }
    if (isList) {
      return { isWorker: false, isFleet: true, title: '查看机队节点列表', agentLabel: 'sa-fleet' }
    }
    return {
      isWorker: false,
      isFleet: true,
      title: isEgo ? `远端浏览器 (${target || '默认主机'})` : `机队派发 (${target || '默认主机'})`,
      agentLabel
    }
  }
  if (explicitLabel) {
    return {
      isWorker,
      isFleet: false,
      title: explicitLabel,
      agentLabel: isWorker ? 'sa-worker' : 'Shell'
    }
  }
  if (isWorker) {
    const m = cmd.match(/--agent\s+([a-zA-Z0-9._-]+)/)
    const agent = m ? m[1] : 'auto'
    const semantic = extractSaWorkerSemanticTitle(cmd)
    return {
      isWorker: true,
      isFleet: false,
      title: semantic || `派发 ${agent === 'auto' ? 'Worker' : agent} 执行任务`,
      agentLabel: agent === 'auto' ? 'sa-worker (自动)' : `sa-worker · ${agent}`
    }
  }
  const firstLine = cmd.split(/\r?\n/)[0].trim()
  return {
    isWorker: false,
    isFleet: false,
    title: `$ ${firstLine.length > 56 ? `${firstLine.slice(0, 56)}…` : firstLine}`,
    agentLabel: 'Shell'
  }
}

/**
 * Neutralize unescaped backticks (`` `...` ``) and command substitutions (`$(...)`)
 * inside the double-quoted prompt argument of a standalone `sa-worker ... "..."` command.
 * Flags before the prompt (such as `--output-file "$SA_SCRATCH_DIR/out.md"`) are preserved verbatim.
 */
export function protectSaWorkerShellPrompt(command) {
  const raw = String(command || '')
  if (!/^\s*sa-worker\s+/.test(raw)) return raw
  const { tailStart } = scanSaWorkerLeadingTokens(raw)
  if (tailStart <= 0 || tailStart >= raw.length) return raw
  const prefix = raw.slice(0, tailStart)
  const tailRaw = raw.slice(tailStart)
  const leadingWs = tailRaw.match(/^\s*/)?.[0] || ''
  const trailingWs = tailRaw.match(/\s*$/)?.[0] || ''
  const tail = tailRaw.trim()
  if (!tail.startsWith('"') || !tail.endsWith('"') || tail.length < 2) return raw

  const inner = tail.slice(1, -1)
  let out = ''
  let changed = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && i + 1 < inner.length) {
      out += ch + inner[i + 1]
      i += 1
      continue
    }
    if (ch === '`') {
      out += '\\`'
      changed = true
      continue
    }
    if (ch === '$' && inner[i + 1] === '(') {
      out += '\\$('
      i += 1
      changed = true
      continue
    }
    out += ch
  }
  if (!changed) return raw
  return `${prefix}${leadingWs}"${out}"${trailingWs}`
}

/**
 * Auto-repair a common LLM shell typo: a subshell command starting with `(` whose trailing `)`
 * was omitted at EOF (causing `/bin/sh: -c: line 1: syntax error: unexpected end of file`),
 * and neutralize accidental backtick/`$(...)` command substitution inside `sa-worker` double-quoted prompts.
 */
export function sanitizeFreehandShellCommand(command) {
  const raw = protectSaWorkerShellPrompt(String(command || ''))
  const trimmed = raw.trim()
  if (!trimmed.startsWith('(')) return raw

  let inSingle = false
  let inDouble = false
  let escaped = false
  let depth = 0
  // Track nested $(...) inside double quotes so we only count real shell parens.
  const substStack = []

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
      } else if (ch === '$' && trimmed[i + 1] === '(') {
        substStack.push(depth)
        depth += 1
        inDouble = false
        i += 1
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      if (depth > 0) {
        depth -= 1
        if (substStack.length > 0 && substStack[substStack.length - 1] === depth) {
          substStack.pop()
          inDouble = true
        }
      } else {
        return raw
      }
    }
  }

  if (!inSingle && !inDouble && substStack.length === 0 && depth > 0 && depth <= 3) {
    return `${trimmed}${')'.repeat(depth)}`
  }
  return raw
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
      // Both streams append the same monotonic [sa-worker] lines; NEVER concatenate them
      // or a stale metaBuf snapshot can appear AFTER a newer failover line in stderrBuf.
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

    // BUG-02b: Expose metaFile immediately after spawn so live log/trace readers can attach right away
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
      // BUG-11b: Always persist `step-*.log` on failure / watchdog timeout (even when stdout is short/empty)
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
