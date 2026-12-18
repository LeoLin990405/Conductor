import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SCRATCH_BUDGET_WARN_BYTES = 500 * 1024 * 1024

const DEFAULT_THREADS_BASE_DIR = path.join(os.homedir(), '.conductor', 'threads')
const LEDGER_START = '<!-- SA_EVENT_LEDGER_START -->'
const LEDGER_END = '<!-- SA_EVENT_LEDGER_END -->'

const SCRATCH_INTERNAL_PATTERNS = [
  /^roster\.json$/i,
  /^step-\d+\.log$/i,
  /^\.sa-meta-/i,
  /^\./
]

function sanitizeThreadId(threadId) {
  return String(threadId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default'
}

function normalizePath(p) {
  return String(p || '').trim().replace(/\/+$/, '')
}

function sameWorktreePath(a, b) {
  const na = normalizePath(a)
  const nb = normalizePath(b)
  if (!na || !nb) return false
  return na === nb
}

function summarizeText(raw, maxLen = 220) {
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
// Per-file (mtimeMs, size) read cache so getSnapshot's frequent readThreadEvents calls avoid re-parsing events.jsonl.
const eventsReadCache = new Map()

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
    let lastSeq = lastSeqCache.get(eventsPath)
    if (lastSeq === undefined) {
      lastSeq = readTailLastSeq(eventsPath)
    }
    const nextSeq = lastSeq + 1
    const record = {
      seq: nextSeq,
      ts: Number(event.ts || Date.now()),
      threadId: String(threadId),
      turnId: event.turnId ? String(event.turnId) : null,
      worktreePath: normalizePath(event.worktreePath) || null,
      worktreeName: event.worktreeName ? String(event.worktreeName).slice(0, 120) : '',
      type: String(event.type),
      payload: event.payload && typeof event.payload === 'object' ? event.payload : {}
    }
    fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    lastSeqCache.set(eventsPath, nextSeq)
    if (lastSeqCache.size > 256) {
      const oldest = lastSeqCache.keys().next().value
      lastSeqCache.delete(oldest)
    }
    try {
      fs.chmodSync(eventsPath, 0o600)
    } catch {
      // ignore chmod failures on restricted fs
    }
    return record
  } catch {
    return null
  }
}

export function backfillThreadEventsIfNeeded(thread, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!thread?.id || !Array.isArray(thread.messages) || thread.messages.length === 0) return false
  const eventsPath = getThreadEventsPath(thread.id, baseDir)
  if (fs.existsSync(eventsPath)) return false

  const records = []
  let seq = 0
  const push = (ev) => {
    seq += 1
    records.push({
      seq,
      ts: Number(ev.ts || Date.now()),
      threadId: String(thread.id),
      turnId: ev.turnId ? String(ev.turnId) : null,
      worktreePath: normalizePath(ev.worktreePath) || null,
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
    const wtPath = normalizePath(m.worktreePath) || null
    const wtName = String(m.worktreeName || '')
    const turnId = m.id || `turn_${seq + 1}`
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
    fs.mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 })
    const tmp = `${eventsPath}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, eventsPath)
    lastSeqCache.set(eventsPath, seq)
    return true
  } catch {
    return false
  }
}

export function listScratchArtifacts(scratchDir, { maxFiles = 20 } = {}) {
  if (!scratchDir || !fs.existsSync(scratchDir)) return []
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
    const out = []
    for (const ent of entries) {
      if (!ent.isFile()) continue
      if (SCRATCH_INTERNAL_PATTERNS.some((re) => re.test(ent.name))) continue
      const full = path.join(scratchDir, ent.name)
      try {
        const st = fs.statSync(full)
        out.push({
          name: ent.name,
          path: full,
          bytes: st.size,
          mtimeMs: st.mtimeMs
        })
      } catch {
        // ignore vanished file
      }
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return out.slice(0, maxFiles)
  } catch {
    return []
  }
}

function resolveSafeScratchTarget(scratchDir, name) {
  const cleanName = String(name || '').trim()
  if (!scratchDir || !cleanName) return { ok: false, error: '无效的文件或目录名' }
  if (
    cleanName === '.' ||
    cleanName === '..' ||
    cleanName.includes('/') ||
    cleanName.includes('\\') ||
    cleanName.includes('\0') ||
    /^\.sa-meta-/i.test(cleanName)
  ) {
    return { ok: false, error: '非法路径名称（仅允许访问当前工单 scratch 一级条目）' }
  }
  try {
    if (!fs.existsSync(scratchDir)) return { ok: false, error: '当前工单尚无 scratch 产物目录' }
    const baseReal = fs.realpathSync(scratchDir)
    const targetPath = path.resolve(baseReal, cleanName)
    if (!targetPath.startsWith(`${baseReal}${path.sep}`)) {
      return { ok: false, error: '路径越界，已拒绝访问' }
    }
    if (!fs.existsSync(targetPath)) return { ok: false, error: '目标文件或目录不存在' }
    const lst = fs.lstatSync(targetPath)
    if (lst.isSymbolicLink()) {
      const linkReal = fs.realpathSync(targetPath)
      if (!linkReal.startsWith(`${baseReal}${path.sep}`)) {
        return { ok: false, error: '符号链接指向 scratch 目录之外，已拒绝' }
      }
    }
    return { ok: true, baseReal, targetPath, name: cleanName, stat: lst }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

async function measureDirectoryBytes(dirPath) {
  try {
    const { stdout } = await execFileAsync('du', ['-sk', dirPath], { timeout: 2500, maxBuffer: 64 * 1024 })
    const kb = Number(String(stdout || '').trim().split(/\s+/)[0])
    if (Number.isFinite(kb) && kb >= 0) return kb * 1024
  } catch {
    // fallback to bounded JS walk
  }
  let total = 0
  let visited = 0
  const stack = [dirPath]
  while (stack.length > 0 && visited < 4000) {
    const cur = stack.pop()
    try {
      const ents = fs.readdirSync(cur, { withFileTypes: true })
      for (const e of ents) {
        visited += 1
        if (visited >= 4000) break
        const p = path.join(cur, e.name)
        try {
          if (e.isDirectory()) stack.push(p)
          else if (e.isFile()) total += fs.statSync(p).size
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return total
}

function classifyScratchItem(name, isDir) {
  if (isDir) return 'dir'
  if (/\.log$/i.test(name)) return 'log'
  if (/\.(?:md|markdown|txt|patch|diff|json|ya?ml|csv|sql|py|ts|tsx|js|mjs|sh)$/i.test(name)) return 'doc'
  return 'file'
}

export async function inspectScratchDirectory(scratchDir, { maxItems = 80 } = {}) {
  if (!scratchDir || !fs.existsSync(scratchDir)) {
    return { ok: true, dir: scratchDir || '', totalBytes: 0, overBudget: false, items: [] }
  }
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
    const rawItems = []
    for (const ent of entries) {
      if (/^(?:roster\.json|\.sa-meta-|\.)/i.test(ent.name)) continue
      const full = path.join(scratchDir, ent.name)
      try {
        const st = fs.lstatSync(full)
        if (st.isSymbolicLink()) continue
        const isDir = st.isDirectory()
        if (!isDir && !st.isFile()) continue
        rawItems.push({ name: ent.name, full, isDir, mtimeMs: st.mtimeMs, fileBytes: isDir ? 0 : st.size })
      } catch {
        // ignore vanished entries
      }
    }

    const items = await Promise.all(
      rawItems.map(async (it) => {
        const bytes = it.isDir ? await measureDirectoryBytes(it.full) : it.fileBytes
        return {
          name: it.name,
          kind: classifyScratchItem(it.name, it.isDir),
          isDir: it.isDir,
          bytes,
          mtimeMs: it.mtimeMs
        }
      })
    )

    items.sort((a, b) => {
      // Surface oversized directories (>10 MB) or newest docs clearly
      if (a.isDir !== b.isDir && (a.bytes >= 10 * 1024 * 1024 || b.bytes >= 10 * 1024 * 1024)) {
        return b.bytes - a.bytes
      }
      return b.mtimeMs - a.mtimeMs
    })

    const totalBytes = items.reduce((acc, x) => acc + Number(x.bytes || 0), 0)
    return {
      ok: true,
      dir: scratchDir,
      totalBytes,
      overBudget: totalBytes >= SCRATCH_BUDGET_WARN_BYTES,
      budgetWarnBytes: SCRATCH_BUDGET_WARN_BYTES,
      items: items.slice(0, maxItems)
    }
  } catch (err) {
    return { ok: false, dir: scratchDir, totalBytes: 0, overBudget: false, items: [], error: String(err?.message || err) }
  }
}

export function readScratchArtifact(scratchDir, name, { maxBytes = 120 * 1024 } = {}) {
  const resolved = resolveSafeScratchTarget(scratchDir, name)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  if (resolved.stat.isDirectory()) {
    return { ok: false, error: '该条目是目录，无法按文本预览（可在列表查看空间占用或按需清理）' }
  }
  try {
    const totalBytes = resolved.stat.size
    const readLen = Math.min(totalBytes, Math.max(4096, Number(maxBytes) || 120 * 1024))
    const fd = fs.openSync(resolved.targetPath, 'r')
    let buf
    try {
      const rawBuf = Buffer.alloc(readLen)
      const bytesRead = fs.readSync(fd, rawBuf, 0, readLen, 0)
      buf = rawBuf.subarray(0, bytesRead)
    } finally {
      fs.closeSync(fd)
    }
    const probeLen = Math.min(buf.length, 4096)
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) {
        return { ok: false, error: '该文件为二进制产物，不支持文本预览' }
      }
    }
    return {
      ok: true,
      name: resolved.name,
      path: resolved.targetPath,
      bytes: totalBytes,
      truncated: totalBytes > readLen,
      isMarkdown: /\.(?:md|markdown)$/i.test(resolved.name),
      content: buf.toString('utf8')
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

export async function deleteScratchArtifact(scratchDir, name) {
  const resolved = resolveSafeScratchTarget(scratchDir, name)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  try {
    fs.rmSync(resolved.targetPath, { recursive: true, force: true })
    const next = await inspectScratchDirectory(scratchDir)
    return { ok: true, deleted: resolved.name, ...next }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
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
  maxCompleted = 10,
  maxFailed = 4,
  maxChars = 2800
} = {}) {
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  const rawEvents = readAllEventsRaw(eventsPath)
  const targetWt = normalizePath(worktreePath)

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

  if (completed.length === 0 && interrupted.length === 0 && artifacts.length === 0) {
    return {
      block: '',
      completedCount: 0,
      interruptedCount: 0,
      artifactCount: 0,
      ignoredOtherRepoSteps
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
      const who = [p.agentLabel || p.agentId, [p.modelProvider, p.modelUsed].filter(Boolean).join('/') || p.modelUsed].filter(Boolean).join('/')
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

  return {
    block: lines.join('\n').slice(0, maxChars),
    completedCount: completed.length,
    interruptedCount: interrupted.length,
    artifactCount: artifacts.length,
    ignoredOtherRepoSteps
  }
}

/**
 * Auto-record a completed step into a managed section of `memory.md` without
 * disturbing any human-written notes outside the markers.
 */
export function upsertMemoryLedgerEntry({ memoryFile, entry, maxEntries = 16 } = {}) {
  if (!memoryFile || !entry?.title) return false
  try {
    fs.mkdirSync(path.dirname(memoryFile), { recursive: true, mode: 0o700 })
    const existing = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf8') : ''
    const who = [entry.agentLabel || entry.agentId, [entry.modelProvider, entry.modelUsed].filter(Boolean).join('/') || entry.modelUsed].filter(Boolean).join('/')
    const sec = entry.elapsedMs ? `${Math.round(entry.elapsedMs / 1000)}s` : ''
    const repo = entry.worktreeName ? `[${entry.worktreeName}] ` : ''
    const files =
      Array.isArray(entry.changedFiles) && entry.changedFiles.length > 0
        ? ` | 改动: ${entry.changedFiles.slice(0, 4).map((f) => f.path || f).join(', ')}`
        : ''
    const digest = summarizeText(entry.summary || entry.output || '', 180)
    const line = `- ✅ ${repo}**${String(entry.title).slice(0, 90)}** (${[who, sec].filter(Boolean).join(', ')})${files}${digest ? ` — ${digest}` : ''}`

    const startIdx = existing.indexOf(LEDGER_START)
    const endIdx = existing.indexOf(LEDGER_END)
    let userBody = existing
    let ledgerLines = []

    if (startIdx >= 0 && endIdx > startIdx) {
      const before = existing.slice(0, startIdx).trimEnd()
      const after = existing.slice(endIdx + LEDGER_END.length).trimStart()
      userBody = [before, after].filter(Boolean).join('\n\n')
      const inside = existing.slice(startIdx + LEDGER_START.length, endIdx)
      ledgerLines = inside
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('- ✅ '))
    }

    ledgerLines.push(line)
    if (ledgerLines.length > maxEntries) {
      ledgerLines = ledgerLines.slice(-maxEntries)
    }

    const managedBlock = [
      LEDGER_START,
      '## 自动沉淀 · 已完成步骤账本（断点续跑依据）',
      ...ledgerLines,
      LEDGER_END
    ].join('\n')

    const next = userBody.trim() ? `${userBody.trimEnd()}\n\n${managedBlock}\n` : `${managedBlock}\n`
    const tmp = `${memoryFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, next, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, memoryFile)
    return true
  } catch {
    return false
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
    try {
      fs.chmodSync(tracePath, 0o600)
    } catch {
      // ignore
    }
    return rec
  } catch {
    return null
  }
}

/**
 * Auto-distill large worker outputs (> 1500 chars) into a clean, compact markdown digest
 * inside `$SA_SCRATCH_DIR/digest-<turnTag>-<pillKey>.md` so downstream workers don't waste
 * time reading 50KB+ raw terminal logs or colliding across turns.
 */
export function writeStepDigest({
  scratchDir,
  turnId = '',
  pillKey = 'step',
  title = '',
  agentLabel = '',
  modelUsed = '',
  output = '',
  changedFiles = [],
  minOutputChars = 1500,
  maxDigestChars = 2400
} = {}) {
  const raw = String(output || '')
  if (!scratchDir || raw.length < minOutputChars) return null
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
    const safeKey = String(pillKey || 'step').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
    const shortTurn = String(turnId || '')
      .replace(/^m_[au]_/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(-10)
    const fileName = shortTurn ? `digest-${shortTurn}-${safeKey}.md` : `digest-${safeKey}.md`
    const digestPath = path.join(scratchDir, fileName)
    const cleanedLines = raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => {
        const t = l.trim()
        if (!t) return false
        if (t.startsWith('[sa-worker]') || t.startsWith('[sa-worker:')) return false
        // Never allow raw stream-json protocol frames (init / user prompt echo) to pollute step digests
        if (t.startsWith('{"type":')) return false
        if (/^执行命令:|^thinking\b|^Reading\b/i.test(t)) return false
        return true
      })

    const head = cleanedLines.slice(0, 18)
    const tail = cleanedLines.length > 36 ? cleanedLines.slice(-18) : cleanedLines.slice(18)
    const body =
      cleanedLines.length > 36
        ? [...head, '', `... (omitted ${cleanedLines.length - 36} middle lines; full output in step log) ...`, '', ...tail].join('\n')
        : cleanedLines.join('\n')

    const header = [
      `# Step Digest: ${title || safeKey}`,
      `- Worker: ${[agentLabel, modelUsed].filter(Boolean).join(' / ') || 'worker'}`,
      Array.isArray(changedFiles) && changedFiles.length > 0
        ? `- Changed files: ${changedFiles.slice(0, 12).map((f) => f.path || f).join(', ')}`
        : null,
      ''
    ]
      .filter((x) => x !== null)
      .join('\n')

    const content = `${header}${body.slice(0, maxDigestChars)}\n`
    fs.writeFileSync(digestPath, content, { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(digestPath, 0o600)
    } catch {
      // ignore
    }
    return digestPath
  } catch {
    return null
  }
}

/**
 * Safely prune orphaned, empty/smoke-test thread workspace directories left behind under
 * `~/.conductor/threads/` that are no longer referenced by `super-threads.json`.
 * Strict safety gates:
 *   1. Directory name is NOT in `activeThreadIds`
 *   2. Older than `minAgeMs` (default 10 min) so in-flight threads are never touched
 *   3. `events.jsonl` has at most `maxEvents` (default 3) lines
 *   4. `memory.md` is missing or <= 32 bytes
 *   5. `scratch/` contains ZERO user artifacts (ignoring `roster.json` and `.sa-meta-*`)
 */
export function pruneOrphanThreadDirs(
  activeThreadIds,
  threadsBaseDir = DEFAULT_THREADS_DIR,
  { minAgeMs = 10 * 60 * 1000, maxEvents = 3, now = Date.now() } = {}
) {
  const removed = []
  if (!threadsBaseDir || !fs.existsSync(threadsBaseDir)) {
    return { ok: true, removed }
  }
  const activeSet = activeThreadIds instanceof Set ? activeThreadIds : new Set(activeThreadIds || [])
  try {
    const entries = fs.readdirSync(threadsBaseDir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue
      const name = ent.name
      if (activeSet.has(name) || name.startsWith('.')) continue
      const dir = path.join(threadsBaseDir, name)
      try {
        const st = fs.lstatSync(dir)
        if (st.isSymbolicLink() || !st.isDirectory()) continue
        let latestMtime = st.mtimeMs || 0
        const evPath = path.join(dir, 'events.jsonl')
        if (fs.existsSync(evPath)) {
          const evStat = fs.statSync(evPath)
          latestMtime = Math.max(latestMtime, evStat.mtimeMs || 0)
          if (evStat.size > 16384) continue
          const lineCount = fs
            .readFileSync(evPath, 'utf8')
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0).length
          if (lineCount > maxEvents) continue
        }
        const memPath = path.join(dir, 'memory.md')
        if (fs.existsSync(memPath)) {
          const memStat = fs.statSync(memPath)
          latestMtime = Math.max(latestMtime, memStat.mtimeMs || 0)
          if (memStat.size > 32) continue
        }
        const scratchDir = path.join(dir, 'scratch')
        let hasUserScratch = false
        if (fs.existsSync(scratchDir)) {
          const sEntries = fs.readdirSync(scratchDir, { withFileTypes: true })
          for (const se of sEntries) {
            if (/^(?:roster\.json|\.sa-meta-|\.)/i.test(se.name)) continue
            hasUserScratch = true
            break
          }
        }
        if (hasUserScratch) continue
        if (now - latestMtime < minAgeMs) continue
        fs.rmSync(dir, { recursive: true, force: true })
        removed.push(name)
      } catch {
        // fail-open per directory
      }
    }
  } catch {
    return { ok: false, removed }
  }
  return { ok: true, removed }
}
