import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getLocalHostId, validateFleetHostId } from './fleet-hosts.mjs'
import { extractReadableOutput } from './headless-runner.mjs'
import { formatModelIdentity } from './model-identity.mjs'
import { matchProjectForWorktreePath, readProjectBrief } from './project-briefs.mjs'

export const DEFAULT_THREADS_PATH = path.join(os.homedir(), '.conductor', 'super-threads.json')
export const MAX_PERSISTED_THREADS = 30
export const MAX_PERSISTED_MSGS_PER_THREAD = 120

const REPO_IGNORE_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.DS_Store'
])

/**
 * Build a concise (<1.8KB) read-only repository grounding snapshot so the Supervisor Router
 * immediately understands what repo it is operating on without burning Step 1 blind.
 */
export function buildInstantWorkspaceBrief(worktreePath) {
  const dir = String(worktreePath || '').trim()
  if (!dir || dir === os.homedir() || !fs.existsSync(dir)) return ''
  try {
    const matched = matchProjectForWorktreePath(dir)
    if (matched?.id) {
      const cached = readProjectBrief(matched.id)
      if (cached?.content && cached.content.trim()) {
        return cached.content.trim().slice(0, 1800)
      }
    }
  } catch {
    // fall through to lightweight directory/README scan
  }
  const lines = []
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !REPO_IGNORE_ENTRIES.has(e.name) && !e.name.startsWith('.'))
      .slice(0, 28)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    if (entries.length > 0) {
      lines.push(`Top-level entries: ${entries.join(', ')}`)
    }
  } catch {
    // ignore
  }
  try {
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      if (pkg?.name || pkg?.description) {
        lines.push(`package.json: ${pkg.name || ''}${pkg.description ? ` — ${String(pkg.description).slice(0, 160)}` : ''}`)
      }
    }
  } catch {
    // ignore
  }
  for (const name of ['README.md', 'README.zh-CN.md', 'README']) {
    const rp = path.join(dir, name)
    if (fs.existsSync(rp)) {
      try {
        const head = fs
          .readFileSync(rp, 'utf8')
          .split(/\r?\n/)
          .slice(0, 24)
          .join('\n')
          .trim()
        if (head) {
          lines.push(`${name} excerpt:\n${head.slice(0, 900)}`)
        }
      } catch {
        // ignore
      }
      break
    }
  }
  return lines.join('\n').slice(0, 1800)
}

export function isConcreteWorktreeSelector(sel) {
  const clean = String(sel || '').trim()
  return Boolean(clean && clean !== 'active' && clean !== 'current')
}

export function normalizeFsPath(p) {
  return String(p || '').trim().replace(/\/+$/, '')
}

export function inferLegacyAnchorWorktree(thread) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const homeDir = normalizeFsPath(os.homedir())
  let fallback = null
  for (const m of msgs) {
    if (m?.role !== 'assistant') continue
    const p = normalizeFsPath(m.worktreePath)
    if (!p) continue
    const candidate = { path: p, name: String(m.worktreeName || '').trim() }
    if (!fallback) fallback = candidate
    if (p !== homeDir && p !== '/tmp' && p !== '/private/tmp') {
      return candidate
    }
  }
  return fallback
}

export function isWorkbenchArtifactPath(filePath) {
  const clean = String(filePath || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
  if (!clean) return true
  if (clean === '.orca' || clean.startsWith('.orca/') || clean.includes('/.orca/')) return true
  if (/\.(?:superagent|memhub)$/i.test(clean)) return true
  return false
}

export function diffChangedFiles(beforeList = [], afterList = []) {
  const beforeByPath = new Map()
  for (const item of beforeList || []) {
    if (item?.path) beforeByPath.set(item.path, item)
  }
  const delta = []
  for (const item of afterList || []) {
    if (!item?.path || isWorkbenchArtifactPath(item.path)) continue
    const prev = beforeByPath.get(item.path)
    const statusChanged = !prev || prev.status !== item.status
    const mtimeAdvanced =
      prev && typeof item.mtimeMs === 'number' && typeof prev.mtimeMs === 'number' && item.mtimeMs > prev.mtimeMs + 1
    if (statusChanged || mtimeAdvanced) {
      delta.push({ status: item.status || 'M', path: item.path })
    }
  }
  return delta
}

export function mergeChangedFileLists(uncommitted = [], committed = []) {
  const byPath = new Map()
  for (const item of committed || []) {
    if (item?.path && !isWorkbenchArtifactPath(item.path)) {
      byPath.set(item.path, { status: item.status || 'M', path: item.path })
    }
  }
  for (const item of uncommitted || []) {
    if (item?.path && !isWorkbenchArtifactPath(item.path)) {
      byPath.set(item.path, { status: item.status || 'M', path: item.path })
    }
  }
  return Array.from(byPath.values()).slice(0, 60)
}

export function extractCleanThreadTitle(rawText, opts = {}) {
  const isStringOverride = typeof opts === 'string'
  const fallback = !isStringOverride && typeof opts?.fallback === 'string' ? opts.fallback : '新协作对话'
  const maxChars = !isStringOverride && Number.isFinite(Number(opts?.maxChars)) ? Number(opts.maxChars) : 36
  const explicit = isStringOverride ? opts.trim() : typeof opts?.explicitTitle === 'string' ? opts.explicitTitle.trim() : ''
  if (explicit) return explicit.slice(0, 64)

  const cleaned = String(rawText || '')
    // Strip ANSI escape sequences
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
    // Strip markdown fenced code blocks markers
    .replace(/```[a-zA-Z0-9_-]*\s*/g, ' ')
    // Strip leading slash command prefix like "/review "
    .replace(/^\s*\/[a-zA-Z0-9_-]+\s+/, '')
    // Strip leading markdown headings/quotes/bullets
    .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned ? cleaned.slice(0, maxChars) : fallback
}

export function formatCleanWakeupWorkerLabel(agentLabel, agentId, modelUsed) {
  const cleanAgent = String(agentLabel || agentId || 'worker').trim()
  const cleanModel = formatModelIdentity(modelUsed)
    .replace(/[·•\s]*默认$/u, '')
    .trim()
  if (!cleanModel) return cleanAgent
  if (cleanAgent.toLowerCase() === cleanModel.toLowerCase()) return cleanAgent
  return `${cleanAgent} · ${cleanModel}`
}

export function buildWakeupJobExcerpt(pill, maxChars = 360) {
  const raw = extractReadableOutput(String(pill?.output || pill?.progressTail || pill?.error || '')).trim()
  if (!raw) return ''
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[sa-worker]') && !l.startsWith('{"type":'))
    .slice(0, 5)
  const joined = lines.join('\n').trim()
  if (!joined) return ''
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
}

export function loadThreadsSync(
  storePath = DEFAULT_THREADS_PATH,
  { validateHostFn = validateFleetHostId, getLocalHostIdFn = getLocalHostId } = {}
) {
  try {
    if (fs.existsSync(storePath)) {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      if (Array.isArray(parsed)) {
        // Recover any thread left stuck in working/delegating after a crash/restart
        for (const th of parsed) {
          th.engine = 'freehand'
          try {
            th.targetHost = validateHostFn(th.targetHost || getLocalHostIdFn(), { allowAuto: true })
          } catch {
            th.targetHost = getLocalHostIdFn()
          }
          // Pin legacy unpinned threads back to their original turn-1 repository so focus changes never drift them
          if (!isConcreteWorktreeSelector(th.worktreeSelector)) {
            const anchor = inferLegacyAnchorWorktree(th)
            if (anchor?.path) {
              th.worktreeSelector = `path:${anchor.path}`
              th.worktreePath = anchor.path
              if (anchor.name) th.worktreeName = anchor.name
            }
          } else if (String(th.worktreeSelector).startsWith('path:') && !th.worktreePath) {
            th.worktreePath = normalizeFsPath(String(th.worktreeSelector).slice(5))
          }
          for (const msg of th?.messages || []) {
            if (msg.role === 'assistant' && ['thinking', 'delegating', 'synthesizing'].includes(msg.status)) {
              msg.status = 'error'
              msg.error = msg.error || '插件重启，上轮后台执行已中断（可点「重试本轮」继续）'
            }
            if (
              msg.role === 'assistant' &&
              (msg.status === 'awaiting_dispatch' || (msg.dispatchApproval && !msg.dispatchApproval.resolvedAt))
            ) {
              if (msg.dispatchApproval && !msg.dispatchApproval.resolvedAt) {
                msg.dispatchApproval.resolvedAt = Date.now()
                msg.dispatchApproval.decision = msg.dispatchApproval.decision || 'expired'
                msg.dispatchApproval.status = 'expired'
              }
              if (msg.status === 'awaiting_dispatch') {
                msg.status = 'error'
                msg.error = msg.error || '插件重启，待确认的派发方案已失效（可点「重试本轮」重新规划）'
                msg.finishedAt = msg.finishedAt || Date.now()
              }
            }
            for (const d of msg?.delegations || []) {
              if (d.status === 'working' || d.status === 'pending') {
                d.status = 'cancelled'
                d.error = d.error || '插件重启中断'
              }
            }
          }
        }
        return parsed
      }
    }
  } catch {
    // ignore corrupt file
  }
  return []
}

export function compactThreadsForDisk(
  threads,
  { maxThreads = MAX_PERSISTED_THREADS, maxMsgsPerThread = MAX_PERSISTED_MSGS_PER_THREAD } = {}
) {
  return (threads || []).slice(0, maxThreads).map((t) => {
    if (!t || !Array.isArray(t.messages)) return t
    const boundedMsgs = t.messages.length > maxMsgsPerThread ? t.messages.slice(-maxMsgsPerThread) : t.messages
    return {
      ...t,
      messages: boundedMsgs.map((m) => {
        if (!m || typeof m !== 'object') return m
        const isSettled = !['thinking', 'delegating', 'synthesizing'].includes(String(m.status || ''))
        let nextMsg = m
        // Slim recalledMemories on settled messages (drops large bodies/raw payloads that bloat super-threads.json ~40%)
        if (isSettled && Array.isArray(m.recalledMemories) && m.recalledMemories.length > 0) {
          const slimMemories = m.recalledMemories.slice(0, 6).map((rm) => {
            if (!rm || typeof rm !== 'object') return rm
            const rawSnippet = String(rm.snippet || rm.excerpt || rm.summary || rm.body || rm.content || '').trim()
            return {
              ...(rm.id ? { id: rm.id } : {}),
              ...(rm.title ? { title: String(rm.title).slice(0, 120) } : {}),
              ...(rm.type ? { type: rm.type } : {}),
              ...(rm.scope ? { scope: rm.scope } : {}),
              ...(rm.score !== undefined ? { score: rm.score } : {}),
              ...(rawSnippet ? { snippet: rawSnippet.slice(0, 140) } : {})
            }
          })
          nextMsg = { ...nextMsg, recalledMemories: slimMemories }
        }
        if (Array.isArray(m.delegations) && m.delegations.length > 0) {
          const nextDelegations = m.delegations.map((d) => {
            if (!d || d.status === 'working') return d
            let nextD = d
            // When full log is already persisted on disk, keep a crisp 1200-char inline preview in super-threads.json
            if (d.logPath && typeof d.output === 'string' && d.output.length > 1200) {
              nextD = { ...nextD, output: d.output.slice(0, 1200) }
            }
            if (Array.isArray(nextD.traceEvents) && nextD.traceEvents.length > 30) {
              nextD = { ...nextD, traceEvents: nextD.traceEvents.slice(-30) }
            }
            return nextD
          })
          nextMsg = { ...nextMsg, delegations: nextDelegations }
        }
        return nextMsg
      })
    }
  })
}

export function saveThreadsSync(threads, storePath = DEFAULT_THREADS_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true })
  const compact = compactThreadsForDisk(threads)
  const tmp = `${storePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(compact)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, storePath)
}

export function serializeJobSummary(job) {
  const p = job.pill || {}
  return {
    jobId: job.id,
    threadId: job.threadId,
    turnId: job.turnId,
    pillKey: job.pillKey,
    title: p.title || '后台任务',
    role: p.role || 'worker',
    agentId: p.agentId || 'sa-worker',
    agentLabel: p.agentLabel || p.agentId || 'sa-worker',
    vendor: p.vendor || '',
    modelUsed: p.modelUsed || job.act?._resolvedModel || null,
    modelProvider: p.modelProvider || null,
    modelSource: p.modelSource || null,
    execMode: p.execMode || null,
    effort: p.effort || null,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    elapsedMs: job.finishedAt ? Math.max(0, job.finishedAt - job.startedAt) : Date.now() - job.startedAt,
    maxSec: p.maxSec || null,
    idleSec: p.idleSec || null,
    idleMs: Number(p.idleMs || 0),
    activityState: p.activityState || 'active',
    procCount: Number(p.procCount || 1),
    progressTail: String(p.progressTail || '').slice(-220),
    changedFileCount: Array.isArray(p.changedFiles) ? p.changedFiles.length : 0,
    traceCount: Array.isArray(p.traceEvents) ? p.traceEvents.length : 0,
    error: p.error ? String(p.error).slice(0, 180) : null,
    logPath: p.logPath || null,
    digestPath: p.digestPath || null,
    outputFilePath: p.outputFilePath || null,
    worktreeName: job.worktreeInfo?.displayName || ''
  }
}

export function collectThreadJobsHistory(th, runningJobs = [], limit = 24) {
  if (!th || !Array.isArray(th.messages)) return []
  const runningByKey = new Map()
  for (const j of runningJobs || []) {
    runningByKey.set(`${j.turnId}:${j.pillKey}`, serializeJobSummary(j))
  }
  const items = []
  for (let i = th.messages.length - 1; i >= 0 && items.length < limit; i -= 1) {
    const m = th.messages[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
    for (let k = m.delegations.length - 1; k >= 0 && items.length < limit; k -= 1) {
      const d = m.delegations[k]
      if (!d || (d.role !== 'worker' && d.role !== 'fleet')) continue
      const rk = `${m.id}:${d.key}`
      if (runningByKey.has(rk)) {
        items.push(runningByKey.get(rk))
        runningByKey.delete(rk)
        continue
      }
      const isLive = d.status === 'working'
      const jobEntry = {
        jobId: d.jobId || `step_${m.id}_${d.key}`,
        threadId: th.id,
        turnId: m.id,
        pillKey: d.key,
        title: d.title || '后台任务',
        role: d.role || 'worker',
        agentId: d.agentId || 'sa-worker',
        agentLabel: d.agentLabel || d.agentId || 'sa-worker',
        vendor: d.vendor || '',
        status: isLive ? 'running' : d.status || 'done',
        startedAt: d.startedAt || m.createdAt || null,
        elapsedMs: Number(d.elapsedMs || 0),
        changedFileCount: Array.isArray(d.changedFiles) ? d.changedFiles.length : 0,
        traceCount: Array.isArray(d.traceEvents) ? d.traceEvents.length : 0
      }
      if (d.modelUsed) jobEntry.modelUsed = d.modelUsed
      if (d.modelProvider) jobEntry.modelProvider = d.modelProvider
      if (d.modelSource) jobEntry.modelSource = d.modelSource
      if (d.execMode) jobEntry.execMode = d.execMode
      if (d.effort) jobEntry.effort = d.effort
      if (d.finishedAt) jobEntry.finishedAt = d.finishedAt
      if (d.error) jobEntry.error = String(d.error).slice(0, 180)
      if (isLive) {
        if (d.maxSec) jobEntry.maxSec = d.maxSec
        if (d.idleSec) jobEntry.idleSec = d.idleSec
        if (d.idleMs) jobEntry.idleMs = Number(d.idleMs)
        if (d.activityState) jobEntry.activityState = d.activityState
        if (d.procCount && Number(d.procCount) > 1) jobEntry.procCount = Number(d.procCount)
        if (d.progressTail) jobEntry.progressTail = String(d.progressTail).slice(-180)
      }
      items.push(jobEntry)
    }
  }
  for (const rem of runningByKey.values()) items.unshift(rem)
  // Put running jobs first, then newest settled jobs
  items.sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1
    const br = b.status === 'running' ? 0 : 1
    if (ar !== br) return ar - br
    return Number(b.startedAt || 0) - Number(a.startedAt || 0)
  })
  return items.slice(0, limit)
}

export function syncThreadPinnedWorktree(thread, saSnap) {
  if (!thread) return false
  const worktrees = Array.isArray(saSnap?.worktrees) ? saSnap.worktrees : []
  const findByPath = (p) => {
    const norm = normalizeFsPath(p)
    if (!norm) return null
    return worktrees.find((w) => normalizeFsPath(w?.path) === norm) || null
  }
  let mutated = false

  // 1. Recover legacy threads that were saved with worktreeSelector === 'active'
  if (!isConcreteWorktreeSelector(thread.worktreeSelector)) {
    const anchor = inferLegacyAnchorWorktree(thread)
    if (anchor?.path) {
      const hit = findByPath(anchor.path)
      const nextSel = hit?.id ? `id:${hit.id}` : `path:${anchor.path}`
      const nextPath = hit?.path || anchor.path
      const nextName = hit?.displayName || anchor.name || ''
      if (thread.worktreeSelector !== nextSel) {
        thread.worktreeSelector = nextSel
        mutated = true
      }
      if (thread.worktreePath !== nextPath) {
        thread.worktreePath = nextPath
        mutated = true
      }
      if (nextName && thread.worktreeName !== nextName) {
        thread.worktreeName = nextName
        mutated = true
      }
    }
    return mutated
  }

  // 2. Canonicalize path:... -> id:... when the worktree is registered in Orca
  const sel = String(thread.worktreeSelector || '').trim()
  if (sel.startsWith('path:')) {
    const p = normalizeFsPath(sel.slice(5))
    const hit = findByPath(p)
    if (hit?.id) {
      const nextSel = `id:${hit.id}`
      if (thread.worktreeSelector !== nextSel) {
        thread.worktreeSelector = nextSel
        mutated = true
      }
      if (hit.path && thread.worktreePath !== hit.path) {
        thread.worktreePath = hit.path
        mutated = true
      }
      if (hit.displayName && thread.worktreeName !== hit.displayName) {
        thread.worktreeName = hit.displayName
        mutated = true
      }
    } else if (p && thread.worktreePath !== p) {
      thread.worktreePath = p
      mutated = true
    }
    return mutated
  }

  // 3. Keep id:... in sync with its path; self-heal if Orca reassigned workspace UUIDs
  if (sel.startsWith('id:')) {
    const id = sel.slice(3)
    const hit = worktrees.find((w) => w.id === id) || null
    if (hit) {
      if (hit.path && thread.worktreePath !== hit.path) {
        thread.worktreePath = hit.path
        mutated = true
      }
      if (hit.displayName && thread.worktreeName !== hit.displayName) {
        thread.worktreeName = hit.displayName
        mutated = true
      }
    } else if (thread.worktreePath) {
      const byPath = findByPath(thread.worktreePath)
      if (byPath?.id) {
        thread.worktreeSelector = `id:${byPath.id}`
        if (byPath.displayName) thread.worktreeName = byPath.displayName
        mutated = true
      } else if (worktrees.length > 0) {
        // Worktree temporarily closed in Orca: keep path:... pin rather than losing the repo
        thread.worktreeSelector = `path:${normalizeFsPath(thread.worktreePath)}`
        mutated = true
      }
    }
  }
  return mutated
}

export function readStepDetailFromThreads(threads, { threadId = null, msgId = null, pillKey = null, jobId = null } = {}) {
  const list = Array.isArray(threads) ? threads : []
  const th = (threadId ? list.find((t) => t.id === threadId) : null) || list[0] || null
  if (!th) return { ok: false, error: '未找到对应对话线程' }
  let foundMsg = null
  let foundPill = null
  for (let i = (th.messages || []).length - 1; i >= 0; i -= 1) {
    const m = th.messages[i]
    if (msgId && m.id !== msgId) continue
    for (const d of m.delegations || []) {
      if ((jobId && d.jobId === jobId) || (pillKey && d.key === pillKey && (!msgId || m.id === msgId))) {
        foundMsg = m
        foundPill = d
        break
      }
    }
    if (foundPill) break
  }
  if (!foundPill) return { ok: false, error: '未找到该步骤记录' }

  let fullOutput = String(foundPill.output || '')
  const MAX_LOG_READ = 120 * 1024
  if (foundPill.logPath && fs.existsSync(foundPill.logPath)) {
    try {
      const diskTxt = fs.readFileSync(foundPill.logPath, 'utf8')
      if (diskTxt && diskTxt.length > fullOutput.length) {
        fullOutput =
          diskTxt.length > MAX_LOG_READ
            ? `...[前部已截断 ${diskTxt.length - MAX_LOG_READ} 字符，完整日志见 ${foundPill.logPath}]...\n\n${diskTxt.slice(-MAX_LOG_READ)}`
            : diskTxt
      }
    } catch {
      // fallback to in-memory output
    }
  }
  let digestContent = ''
  if (foundPill.digestPath && fs.existsSync(foundPill.digestPath)) {
    try {
      digestContent = fs.readFileSync(foundPill.digestPath, 'utf8').slice(0, 12000)
    } catch {
      // ignore
    }
  }
  return {
    ok: true,
    threadId: th.id,
    msgId: foundMsg.id,
    pillKey: foundPill.key,
    jobId: foundPill.jobId || null,
    title: foundPill.title || '',
    agentId: foundPill.agentId || '',
    agentLabel: foundPill.agentLabel || '',
    modelUsed: foundPill.modelUsed || null,
    modelProvider: foundPill.modelProvider || null,
    modelSource: foundPill.modelSource || null,
    status: foundPill.status,
    command: String(foundPill.command || ''),
    output: fullOutput,
    digestContent,
    progressTail: String(foundPill.progressTail || ''),
    traceEvents: Array.isArray(foundPill.traceEvents) ? foundPill.traceEvents : [],
    changedFiles: Array.isArray(foundPill.changedFiles) ? foundPill.changedFiles : [],
    logPath: foundPill.logPath || null,
    digestPath: foundPill.digestPath || null,
    outputFilePath: foundPill.outputFilePath || null,
    failoverNote: foundPill.failoverNote || null,
    error: foundPill.error || null
  }
}

/**
 * Worker-side full-text search across delegation outputs, trace events, commands,
 * and on-disk scratch logs (`logPath` / `outputFilePath`), keeping IPC payloads tiny
 * even when snapshot payloads are slimmed.
 */
export function searchStepLogsInThreads(threads, { query = '', threadId = null, scope = 'thread', limit = 30 } = {}) {
  const list = Array.isArray(threads) ? threads : []
  const qRaw = String(query || '').trim()
  if (!qRaw) return { ok: true, query: '', matches: [], scannedSteps: 0, truncated: false }
  const qLower = qRaw.toLowerCase()
  const maxMatches = Math.max(1, Math.min(80, Number(limit) || 30))
  const MAX_FILE_SCAN_BYTES = 512 * 1024
  const MAX_STEPS_SCANNED = 160
  const targetThreads =
    scope === 'all'
      ? list.slice(0, 20)
      : [(threadId ? list.find((t) => t.id === threadId) : null) || list[0]].filter(Boolean)

  const matches = []
  let scannedSteps = 0
  let truncated = false

  const makeSnippet = (text, idx) => {
    const start = Math.max(0, idx - 60)
    const end = Math.min(text.length, idx + qRaw.length + 120)
    const chunk = text.slice(start, end).replace(/\s+/g, ' ').trim()
    return `${start > 0 ? '…' : ''}${chunk}${end < text.length ? '…' : ''}`
  }

  const scanTextForMatch = (text, source) => {
    if (!text) return null
    const lower = text.toLowerCase()
    const hitIdx = lower.indexOf(qLower)
    if (hitIdx < 0) return null
    const before = text.slice(0, hitIdx)
    const lineNo = before.split('\n').length
    return { source, lineNo, snippet: makeSnippet(text, hitIdx) }
  }

  outer: for (const th of targetThreads) {
    const msgs = Array.isArray(th.messages) ? th.messages : []
    for (let mi = msgs.length - 1; mi >= 0; mi -= 1) {
      const m = msgs[mi]
      if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
      for (let di = m.delegations.length - 1; di >= 0; di -= 1) {
        const d = m.delegations[di]
        if (!d) continue
        scannedSteps += 1
        if (scannedSteps > MAX_STEPS_SCANNED) {
          truncated = true
          break outer
        }

        let hit = null
        // 1. Check metadata/title/error/command
        const metaHit =
          scanTextForMatch(String(d.error || ''), 'error') ||
          scanTextForMatch(String(d.title || ''), 'title') ||
          scanTextForMatch(String(d.command || ''), 'command')
        if (metaHit) hit = metaHit

        // 2. Check structured trace events
        if (!hit && Array.isArray(d.traceEvents)) {
          for (let ti = 0; ti < d.traceEvents.length; ti += 1) {
            const ev = d.traceEvents[ti]
            const evText = `${ev?.label || ''} ${ev?.detail || ''}`.trim()
            const h = scanTextForMatch(evText, 'trace')
            if (h) {
              hit = { ...h, lineNo: ti + 1 }
              break
            }
          }
        }

        // 3. Check in-memory output first, then on-disk logPath / outputFilePath
        if (!hit && d.output) {
          hit = scanTextForMatch(String(d.output), 'output')
        }
        if (!hit && d.logPath && fs.existsSync(d.logPath)) {
          try {
            const st = fs.statSync(d.logPath)
            let diskTxt = ''
            if (st.size <= MAX_FILE_SCAN_BYTES) {
              diskTxt = fs.readFileSync(d.logPath, 'utf8')
            } else {
              const fd = fs.openSync(d.logPath, 'r')
              try {
                const buf = Buffer.alloc(MAX_FILE_SCAN_BYTES)
                const bytesRead = fs.readSync(fd, buf, 0, MAX_FILE_SCAN_BYTES, st.size - MAX_FILE_SCAN_BYTES)
                diskTxt = buf.subarray(0, bytesRead).toString('utf8')
              } finally {
                fs.closeSync(fd)
              }
            }
            hit = scanTextForMatch(diskTxt, 'log')
          } catch {
            // ignore unreadable scratch file
          }
        }
        if (!hit && d.outputFilePath && fs.existsSync(d.outputFilePath)) {
          try {
            const st = fs.statSync(d.outputFilePath)
            if (st.size <= MAX_FILE_SCAN_BYTES) {
              hit = scanTextForMatch(fs.readFileSync(d.outputFilePath, 'utf8'), 'artifact')
            }
          } catch {
            // ignore
          }
        }

        if (hit) {
          matches.push({
            threadId: th.id,
            threadTitle: th.title || '新协作对话',
            msgId: m.id,
            pillKey: d.key,
            jobId: d.jobId || null,
            title: d.title || '后台任务',
            agentId: d.agentId || '',
            agentLabel: d.agentLabel || d.agentId || '',
            vendor: d.vendor || '',
            modelUsed: d.modelUsed || null,
            modelProvider: d.modelProvider || null,
            modelSource: d.modelSource || null,
            status: d.status || 'done',
            source: hit.source,
            lineNo: hit.lineNo,
            snippet: hit.snippet,
            startedAt: d.startedAt || m.createdAt || 0
          })
          if (matches.length >= maxMatches) {
            truncated = true
            break outer
          }
        }
      }
    }
  }

  return {
    ok: true,
    query: qRaw,
    scope,
    matches,
    scannedSteps,
    truncated
  }
}
