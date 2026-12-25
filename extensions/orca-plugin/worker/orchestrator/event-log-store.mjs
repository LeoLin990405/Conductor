/**
 * orchestrator/event-log-store.mjs — Append-Only Thread Event Log, DET-06 Dedup & Checkpoint Builder (v12.2)
 *
 * Extracted from `chat-store.mjs`:
 *   - Append-only 0o600 JSONL event log (`appendThreadEvent`, `readThreadEvents`)
 *   - Legacy backfill (`backfillThreadEventsIfNeeded`) with DET-06 lifecycle deduplication
 *   - O(1) sequence / lifecycle dedup / read caching with explicit `invalidateThreadEventsCache`
 *   - Repo-scoped durable checkpoint context (`buildEventCheckpointContext`)
 *   - Per-call Supervisor Brain trace log (`appendBrainTrace`)
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { listScratchArtifacts } from './step-log-reader.mjs'

const DEFAULT_CONDUCTOR_DIR = path.join(os.homedir(), '.conductor')
const DEFAULT_THREADS_BASE_DIR = path.join(DEFAULT_CONDUCTOR_DIR, 'threads')

export function normalizeFsPath(p) {
  return String(p || '').trim().replace(/\/+$/, '')
}

export function writeFileAtomicPrivate(targetPath, content, { dirMode, rejectSymlink = false } = {}) {
  const assertNoLink = (p) => {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) {
        throw new Error(`Refusing to write through symbolic link: ${p}`)
      }
    } catch (err) {
      if (err?.code === 'ENOENT') return
      throw err
    }
  }
  const dir = path.dirname(targetPath)
  if (rejectSymlink) assertNoLink(targetPath)
  fs.mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true })
  if (rejectSymlink) assertNoLink(dir)
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmp, 0o600)
      } catch {
        // ignore chmod failures on restricted fs
      }
    }
    if (rejectSymlink) assertNoLink(targetPath)
    fs.renameSync(tmp, targetPath)
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function chmodPrivateBestEffort(filePath) {
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // ignore chmod failures on restricted fs
  }
}

export function formatEventWorkerIdentity(item = {}) {
  return [
    item.agentLabel || item.agentId,
    [item.modelProvider, item.modelUsed].filter(Boolean).join('/') || item.modelUsed
  ]
    .filter(Boolean)
    .join('/')
}

export function sanitizeThreadId(threadId) {
  return String(threadId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default'
}

function sameWorktreePath(a, b) {
  const na = normalizeFsPath(a)
  const nb = normalizeFsPath(b)
  if (!na || !nb) return false
  return na === nb
}

export function summarizeText(raw, maxLen = 220) {
  const clean = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[sa-worker]') && !l.startsWith('[sa-worker:'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

export function getThreadEventsPath(threadId, baseDir = DEFAULT_THREADS_BASE_DIR) {
  const safeId = sanitizeThreadId(threadId)
  return path.join(baseDir, safeId, 'events.jsonl')
}

function readAllEventsRaw(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) return []
  try {
    const raw = fs.readFileSync(eventsPath, 'utf8')
    const out = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && parsed.type) {
          out.push(parsed)
        }
      } catch {
        // skip truncated/corrupt tail line safely
      }
    }
    return out
  } catch {
    return []
  }
}

// Per-file sequence cache so appendThreadEvent stays O(1) instead of re-reading the entire JSONL on every event.
const lastSeqCache = new Map()
// Per-file lifecycle dedup cache (v12.0 DET-06 fix: never emit duplicate `turn.started` per turnId
// or duplicate `worker.runtime` per (turnId, pillKey, agentId, modelUsed)).
const lifecycleDedupCache = new Map()
// Per-file (mtimeMs, size) read cache so getSnapshot's frequent readThreadEvents calls avoid re-parsing events.jsonl.
const eventsReadCache = new Map()

export function makeWorkerRuntimeDedupKey(turnId, payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {}
  return `${String(turnId || '')}|${String(p.pillKey || '')}|${String(p.agentId || '')}|${String(p.modelUsed || '')}`
}

export function invalidateThreadEventsCache(threadId = null, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!threadId) {
    lastSeqCache.clear()
    lifecycleDedupCache.clear()
    eventsReadCache.clear()
    return
  }
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  lastSeqCache.delete(eventsPath)
  lifecycleDedupCache.delete(eventsPath)
  eventsReadCache.delete(eventsPath)
}

function getOrLoadLifecycleDedupState(eventsPath) {
  let stat = null
  try {
    if (eventsPath && fs.existsSync(eventsPath)) stat = fs.statSync(eventsPath)
  } catch {
    stat = null
  }
  const hit = lifecycleDedupCache.get(eventsPath)
  if (hit && (!stat ? hit.size === 0 : hit.size === stat.size && hit.mtimeMs === stat.mtimeMs)) {
    return hit
  }
  const turnStartedIds = new Set()
  const workerRuntimeKeys = new Set()
  if (stat && stat.size > 0) {
    for (const ev of readAllEventsRaw(eventsPath)) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'turn.started' && ev.turnId) {
        turnStartedIds.add(String(ev.turnId))
      } else if (ev.type === 'worker.runtime') {
        workerRuntimeKeys.add(makeWorkerRuntimeDedupKey(ev.turnId, ev.payload))
      }
    }
  }
  const state = {
    size: stat ? stat.size : 0,
    mtimeMs: stat ? stat.mtimeMs : 0,
    turnStartedIds,
    workerRuntimeKeys
  }
  lifecycleDedupCache.set(eventsPath, state)
  if (lifecycleDedupCache.size > 256) {
    const oldest = lifecycleDedupCache.keys().next().value
    lifecycleDedupCache.delete(oldest)
  }
  return state
}

function readAllEventsCached(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) {
    eventsReadCache.delete(eventsPath)
    return { events: [], unfilteredStats: { total: 0, totalAll: 0, turns: 0, completedSteps: 0, failedSteps: 0, cancelledSteps: 0 } }
  }
  let stat = null
  try {
    stat = fs.statSync(eventsPath)
  } catch {
    return { events: [], unfilteredStats: { total: 0, totalAll: 0, turns: 0, completedSteps: 0, failedSteps: 0, cancelledSteps: 0 } }
  }
  const hit = eventsReadCache.get(eventsPath)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit
  }
  const events = readAllEventsRaw(eventsPath)
  const unfilteredStats = {
    total: events.length,
    totalAll: events.length,
    turns: events.filter((e) => e.type === 'turn.started').length,
    completedSteps: events.filter((e) => e.type === 'step.completed').length,
    failedSteps: events.filter((e) => e.type === 'step.failed').length,
    cancelledSteps: events.filter((e) => e.type === 'step.cancelled').length
  }
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, events, unfilteredStats }
  eventsReadCache.set(eventsPath, entry)
  if (eventsReadCache.size > 64) {
    const oldest = eventsReadCache.keys().next().value
    eventsReadCache.delete(oldest)
  }
  return entry
}

function readTailLastSeq(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) return 0
  try {
    const stat = fs.statSync(eventsPath)
    if (!stat.size) return 0
    const tailBytes = Math.min(stat.size, 8192)
    const fd = fs.openSync(eventsPath, 'r')
    try {
      const buf = Buffer.alloc(tailBytes)
      const bytesRead = fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes)
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/).filter((l) => l.trim())
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i])
          if (parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.seq))) {
            return Number(parsed.seq)
          }
        } catch {
          // continue scanning backward
        }
      }
    } finally {
      fs.closeSync(fd)
    }
    const all = readAllEventsRaw(eventsPath)
    return all.length > 0 ? Number(all[all.length - 1].seq || all.length) : 0
  } catch {
    return 0
  }
}

export function appendThreadEvent(threadId, event = {}, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!threadId || !event?.type) return null
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  try {
    fs.mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 })
    const evType = String(event.type)
    const evTurnId = event.turnId ? String(event.turnId) : null
    const evPayload = event.payload && typeof event.payload === 'object' ? event.payload : {}
    const dedup = getOrLoadLifecycleDedupState(eventsPath)
    if (evType === 'turn.started' && evTurnId && dedup.turnStartedIds.has(evTurnId)) {
      return null
    }
    if (evType === 'worker.runtime') {
      const rtKey = makeWorkerRuntimeDedupKey(evTurnId, evPayload)
      if (dedup.workerRuntimeKeys.has(rtKey)) return null
    }
    let lastSeq = lastSeqCache.get(eventsPath)
    if (lastSeq === undefined) {
      lastSeq = readTailLastSeq(eventsPath)
    }
    const nextSeq = lastSeq + 1
    const record = {
      seq: nextSeq,
      ts: Number(event.ts || Date.now()),
      threadId: String(threadId),
      turnId: evTurnId,
      worktreePath: normalizeFsPath(event.worktreePath) || null,
      worktreeName: event.worktreeName ? String(event.worktreeName).slice(0, 120) : '',
      type: evType,
      payload: evPayload
    }
    fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    lastSeqCache.set(eventsPath, nextSeq)
    if (lastSeqCache.size > 256) {
      const oldest = lastSeqCache.keys().next().value
      lastSeqCache.delete(oldest)
    }
    if (evType === 'turn.started' && evTurnId) dedup.turnStartedIds.add(evTurnId)
    if (evType === 'worker.runtime') dedup.workerRuntimeKeys.add(makeWorkerRuntimeDedupKey(evTurnId, evPayload))
    try {
      const st = fs.statSync(eventsPath)
      dedup.size = st.size
      dedup.mtimeMs = st.mtimeMs
    } catch {
      // ignore stat refresh error
    }
    chmodPrivateBestEffort(eventsPath)
    return record
  } catch {
    return null
  }
}

export function backfillThreadEventsIfNeeded(thread, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!thread?.id || !Array.isArray(thread.messages) || thread.messages.length === 0) return false
  const eventsPath = getThreadEventsPath(thread.id, baseDir)
  const existingEvents = fs.existsSync(eventsPath) ? readAllEventsRaw(eventsPath) : []
  if (existingEvents.length > 0) return false

  const existingTurnIds = new Set(
    existingEvents
      .filter((e) => e && e.type === 'turn.started' && e.turnId)
      .map((e) => String(e.turnId))
  )
  const records = []
  let seq = 0
  const push = (ev) => {
    seq += 1
    records.push({
      seq,
      ts: Number(ev.ts || Date.now()),
      threadId: String(thread.id),
      turnId: ev.turnId ? String(ev.turnId) : null,
      worktreePath: normalizeFsPath(ev.worktreePath) || null,
      worktreeName: ev.worktreeName ? String(ev.worktreeName).slice(0, 120) : '',
      type: String(ev.type),
      payload: ev.payload || {}
    })
  }

  let pendingUser = null
  for (const m of thread.messages) {
    if (!m) continue
    if (m.role === 'user') {
      pendingUser = m
      continue
    }
    if (m.role !== 'assistant') continue
    // Skip a brand-new in-flight turn whose live `turn.started` event is about to be recorded;
    // otherwise getSnapshot() during sendMessage() writes a duplicate `mode: 'backfill'` event.
    if (m.status === 'thinking' && !m.finishedAt && (!Array.isArray(m.delegations) || m.delegations.length === 0)) {
      pendingUser = null
      continue
    }
    const wtPath = normalizeFsPath(m.worktreePath) || null
    const wtName = String(m.worktreeName || '')
    const turnId = m.id || `turn_${seq + 1}`
    if (existingTurnIds.has(String(turnId))) {
      pendingUser = null
      continue
    }
    existingTurnIds.add(String(turnId))
    push({
      ts: pendingUser?.createdAt || m.createdAt || Date.now(),
      turnId,
      worktreePath: wtPath,
      worktreeName: wtName,
      type: 'turn.started',
      payload: {
        userText: String(pendingUser?.content || '').slice(0, 400),
        brainId: m.brainId || thread.brainId || '',
        targetHost: m.targetHost || thread.targetHost || '',
        mode: 'backfill'
      }
    })
    pendingUser = null

    for (const d of m.delegations || []) {
      if (!d) continue
      const st = String(d.status || '')
      const type =
        st === 'done'
          ? 'step.completed'
          : st === 'cancelled'
            ? 'step.cancelled'
            : st === 'failed'
              ? 'step.failed'
              : 'step.dispatched'
      push({
        ts: d.finishedAt || d.startedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type,
        payload: {
          pillKey: d.key || '',
          title: String(d.title || '').slice(0, 140),
          role: d.role || 'worker',
          agentId: d.agentId || '',
          agentLabel: d.agentLabel || d.agentId || '',
          vendor: d.vendor || '',
          modelUsed: d.modelUsed || null,
          modelProvider: d.modelProvider || null,
          modelSource: d.modelSource || null,
          execMode: d.execMode || null,
          effort: d.effort || null,
          elapsedMs: Number(d.elapsedMs || 0),
          exitCode: d.exitCode ?? null,
          error: d.error ? String(d.error).slice(0, 260) : null,
          logPath: d.logPath || null,
          changedFiles: Array.isArray(d.changedFiles) ? d.changedFiles.slice(0, 20) : [],
          reviewVerdict: d.reviewVerdict || null,
          summary: summarizeText(d.output || d.progressTail || '', 260)
        }
      })
    }

    if (m.attention?.question) {
      push({
        ts: m.attention.createdAt || m.finishedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type: 'attention.asked',
        payload: {
          question: String(m.attention.question || '').slice(0, 260),
          context: String(m.attention.context || '').slice(0, 260)
        }
      })
      if (m.attention.answeredAt) {
        push({
          ts: m.attention.answeredAt,
          turnId,
          worktreePath: wtPath,
          worktreeName: wtName,
          type: 'attention.answered',
          payload: {
            answer: String(m.attention.answer || '').slice(0, 260)
          }
        })
      }
    }

    if (m.status === 'done') {
      push({
        ts: m.finishedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type: 'turn.completed',
        payload: {
          status: 'done',
          stepCount: Number(m.meter?.step || (m.delegations || []).length || 0),
          workerCalls: Number(m.meter?.workerCalls || 0),
          contentPreview: summarizeText(m.content || '', 300),
          diffStat: String(m.diffStat || '').slice(0, 300)
        }
      })
    } else if (m.status === 'cancelled' || m.status === 'error') {
      push({
        ts: m.finishedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type: 'turn.interrupted',
        payload: {
          status: m.status,
          error: m.error ? String(m.error).slice(0, 240) : null,
          completedSteps: (m.delegations || []).filter((d) => d?.status === 'done').length,
          failedSteps: (m.delegations || []).filter((d) => d?.status === 'failed' || d?.status === 'cancelled').length
        }
      })
    }
  }

  if (records.length === 0) return false
  try {
    writeFileAtomicPrivate(eventsPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, { dirMode: 0o700 })
    lastSeqCache.set(eventsPath, seq)
    lifecycleDedupCache.delete(eventsPath)
    eventsReadCache.delete(eventsPath)
    return true
  } catch {
    return false
  }
}

export function readThreadEvents(
  threadId,
  { baseDir = DEFAULT_THREADS_BASE_DIR, limit = 200, worktreePath = null, types = null } = {}
) {
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  const cached = readAllEventsCached(eventsPath)
  let all = cached.events
  const totalAll = all.length
  const hasFilters = Boolean(worktreePath) || (Array.isArray(types) && types.length > 0)
  if (worktreePath) {
    all = all.filter((e) => !e.worktreePath || sameWorktreePath(e.worktreePath, worktreePath))
  }
  if (Array.isArray(types) && types.length > 0) {
    const typeSet = new Set(types)
    all = all.filter((e) => typeSet.has(e.type))
  }
  const stats = hasFilters
    ? {
        total: all.length,
        totalAll,
        turns: all.filter((e) => e.type === 'turn.started').length,
        completedSteps: all.filter((e) => e.type === 'step.completed').length,
        failedSteps: all.filter((e) => e.type === 'step.failed').length,
        cancelledSteps: all.filter((e) => e.type === 'step.cancelled').length
      }
    : { ...cached.unfilteredStats }
  const sliced = limit > 0 && all.length > limit ? all.slice(-limit) : all
  return { path: eventsPath, total: all.length, events: sliced, stats }
}

/**
 * Build a concise, repo-scoped checkpoint block from the append-only event store
 * and scratch directory so both Breakpoint Resume and follow-up turns ("请继续")
 * inherit finished worker results without repeating expensive work or mixing repos.
 */
export function buildEventCheckpointContext({
  threadId,
  worktreePath = null,
  scratchDir = null,
  baseDir = DEFAULT_THREADS_BASE_DIR,
  resumeTurnId = null,
  blackboardBrief = '',
  maxCompleted = 10,
  maxFailed = 4,
  maxChars = 2800
} = {}) {
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  const rawEvents = readAllEventsRaw(eventsPath)
  const targetWt = normalizeFsPath(worktreePath)
  const trimmedBlackboard = String(blackboardBrief || '').trim()

  // Strictly scope to current repository when known, preventing drifted-repo contamination
  const scopedEvents = targetWt
    ? rawEvents.filter((e) => sameWorktreePath(e.worktreePath, targetWt))
    : rawEvents
  const ignoredOtherRepoSteps = targetWt
    ? rawEvents.filter(
        (e) =>
          (e.type === 'step.completed' || e.type === 'step.failed' || e.type === 'step.cancelled') &&
          e.worktreePath &&
          !sameWorktreePath(e.worktreePath, targetWt)
      ).length
    : 0

  const completed = scopedEvents.filter((e) => e.type === 'step.completed').slice(-maxCompleted)
  const interrupted = scopedEvents
    .filter((e) => {
      if (e.type !== 'step.failed' && e.type !== 'step.cancelled') return false
      if (resumeTurnId) return e.turnId === resumeTurnId
      return true
    })
    .slice(-maxFailed)
  const artifacts = listScratchArtifacts(scratchDir, { maxFiles: 12 })

  if (completed.length === 0 && interrupted.length === 0 && artifacts.length === 0 && !trimmedBlackboard) {
    return {
      block: '',
      completedCount: 0,
      interruptedCount: 0,
      artifactCount: 0,
      ignoredOtherRepoSteps,
      blackboardIncluded: false
    }
  }

  const lines = []
  lines.push(
    resumeTurnId
      ? `[Resume Checkpoint from Durable Event Store — repo: ${targetWt || 'workspace'}]`
      : `[Durable Event Ledger & Scratch Artifacts — repo: ${targetWt || 'workspace'}]`
  )
  if (resumeTurnId) {
    lines.push(
      'RESUME RULE: You are resuming an interrupted turn from a durable breakpoint. NEVER re-dispatch already-completed steps listed below; reuse their summaries, changed files, and scratch artifacts directly, and continue from the interrupted/remaining work.'
    )
  } else {
    lines.push(
      'CONTINUITY RULE: Completed steps & scratch files below already ran on this repository in this thread. Reuse them directly instead of repeating completed research or setup.'
    )
  }

  if (completed.length > 0) {
    lines.push(`Completed steps (${completed.length}):`)
    for (const ev of completed) {
      const p = ev.payload || {}
      const sec = p.elapsedMs ? `${Math.round(p.elapsedMs / 1000)}s` : ''
      const who = formatEventWorkerIdentity(p)
      const files =
        Array.isArray(p.changedFiles) && p.changedFiles.length > 0
          ? ` | files: ${p.changedFiles.slice(0, 5).map((f) => f.path || f).join(', ')}`
          : ''
      const logHint = p.logPath ? ` | log: ${p.logPath}` : ''
      const digest = p.summary ? ` — ${p.summary}` : ''
      lines.push(`- [DONE #${ev.seq}] ${p.title || p.pillKey || 'step'} (${[who, sec].filter(Boolean).join(', ')})${files}${logHint}${digest}`)
    }
  }

  if (interrupted.length > 0) {
    lines.push(`Interrupted / failed steps (${interrupted.length}):`)
    for (const ev of interrupted) {
      const p = ev.payload || {}
      const tag = ev.type === 'step.cancelled' ? 'CANCELLED' : 'FAILED'
      const err = p.error ? ` — ${p.error}` : ''
      lines.push(`- [${tag} #${ev.seq}] ${p.title || p.pillKey || 'step'} (${p.agentLabel || p.agentId || 'worker'})${err}`)
    }
  }

  if (artifacts.length > 0) {
    lines.push(`Existing $SA_SCRATCH_DIR artifacts (${artifacts.length}):`)
    for (const a of artifacts) {
      const kb = a.bytes >= 1024 ? `${(a.bytes / 1024).toFixed(1)}KB` : `${a.bytes}B`
      lines.push(`- ${a.name} (${kb}) -> ${a.path}`)
    }
  }

  if (ignoredOtherRepoSteps > 0) {
    lines.push(`(Note: ${ignoredOtherRepoSteps} step(s) from another repository were isolated and excluded.)`)
  }

  const budget = Math.max(0, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 2800)
  let block = lines.join('\n').slice(0, budget)
  let blackboardIncluded = false
  if (trimmedBlackboard) {
    const bbHeader = '\n\n[Shared Blackboard L1 Findings]\n'
    const remaining = budget - block.length - bbHeader.length
    const bbBudget = Math.min(900, remaining)
    if (bbBudget >= 16) {
      const bbSlice =
        trimmedBlackboard.length > bbBudget
          ? `${trimmedBlackboard.slice(0, bbBudget - 1).trimEnd()}…`
          : trimmedBlackboard
      block = `${block}${bbHeader}${bbSlice}`.slice(0, budget)
      blackboardIncluded = true
    }
  }

  return {
    block,
    completedCount: completed.length,
    interruptedCount: interrupted.length,
    artifactCount: artifacts.length,
    ignoredOtherRepoSteps,
    blackboardIncluded
  }
}

/**
 * Append a sanitized per-call Supervisor Brain telemetry record to
 * `~/.conductor/threads/<threadId>/brain-trace.jsonl` (0600) so wasted steps,
 * format retries, and dispatcher blocks are diagnosable post-run.
 */
export function appendBrainTrace(threadId, entry = {}, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!threadId || !entry || typeof entry !== 'object') return null
  const safeId = sanitizeThreadId(threadId)
  const tracePath = path.join(baseDir, safeId, 'brain-trace.jsonl')
  try {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true, mode: 0o700 })
    const rec = {
      ts: Number(entry.ts || Date.now()),
      threadId: String(threadId),
      turnId: entry.turnId ? String(entry.turnId) : null,
      step: Number(entry.step || 0),
      brainId: String(entry.brainId || ''),
      latencyMs: Math.max(0, Math.round(Number(entry.latencyMs || 0))),
      promptChars: Math.max(0, Math.round(Number(entry.promptChars || 0))),
      outputChars: Math.max(0, Math.round(Number(entry.outputChars || 0))),
      parsedActions: Array.isArray(entry.parsedActions) ? entry.parsedActions.slice(0, 8) : [],
      outcome: String(entry.outcome || 'ok'),
      note: entry.note ? String(entry.note).slice(0, 200) : ''
    }
    fs.appendFileSync(tracePath, `${JSON.stringify(rec)}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodPrivateBestEffort(tracePath)
    return rec
  } catch {
    return null
  }
}
