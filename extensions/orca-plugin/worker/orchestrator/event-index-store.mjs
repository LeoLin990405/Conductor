/**
 * worker/orchestrator/event-index-store.mjs — Pure-Node Incremental Read-Only Cross-Thread Event Index (v12.4.0)
 *
 * Truth Source:
 *   Per-thread `events.jsonl` files under `threadsBaseDir` (`~/.conductor/threads/<threadId>/events.jsonl`)
 *   are ALWAYS the single source of truth. `.event-index.json` is strictly a read-only derived projection
 *   cached atomically with `0600` permissions via `writeFileAtomicPrivate`.
 *
 * Design Invariants:
 *   - Pure Node.js 20/22+ ESM, zero runtime npm dependencies, zero experimental runtime APIs.
 *   - Incremental `(mtimeMs, size)` per-thread cache: unchanged threads incur zero re-parse; deleted threads
 *     are pruned automatically; missing or corrupt `.event-index.json` rebuilds cleanly without throwing or
 *     touching any `events.jsonl`.
 *   - Traversal safety: skips hidden/dot entries and symlinks for thread directories, `events.jsonl`, and cache file.
 *   - Secret hygiene: truncates & redacts secret-like patterns across all externally derived textual fields via `redactSecretTokens`.
 *   - Strict cache validation: every cached record is allowlist-checked (`ALLOWED_INDEXED_EVENT_FIELDS`) and type-checked;
 *     tampered or invalid cache entries force a clean rebuild from `events.jsonl`.
 *   - Bounded tail reads & non-blocking async refresh: reads at most `maxReadBytesPerThread` (default 1 MiB) from the tail
 *     of each `events.jsonl` while skipping lines exceeding `maxLineBytes` (default 64 KiB).
 *   - Fail-open persistence: read-only `threadsBaseDir` still returns full query results without throwing.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { redactSecretTokens } from '../knowledge/index.mjs'
import { normalizeFsPath, writeFileAtomicPrivate } from './event-log-store.mjs'

export const EVENT_INDEX_VERSION = 2
export const EVENT_INDEX_FILENAME = '.event-index.json'
export const DEFAULT_MAX_ENTRIES_PER_THREAD = 500
export const DEFAULT_QUERY_LIMIT = 50
export const MAX_QUERY_LIMIT = 200
export const DEFAULT_MAX_READ_BYTES_PER_THREAD = 1_048_576
export const DEFAULT_EVENT_INDEX_MAX_LINE_BYTES = 65_536

export const ALLOWED_INDEXED_EVENT_FIELDS = Object.freeze([
  'seq',
  'ts',
  'threadId',
  'turnId',
  'type',
  'worktreePath',
  'worktreeName',
  'agentId',
  'vendor',
  'pillKey',
  'title',
  'status',
  'errorPreview',
  'elapsedMs'
])

const ALLOWED_INDEXED_EVENT_FIELD_SET = new Set(ALLOWED_INDEXED_EVENT_FIELDS)

const DEFAULT_THREADS_BASE_DIR = path.join(os.homedir(), '.conductor', 'threads')

function resolveThreadsBaseDir(threadsBaseDir) {
  if (typeof threadsBaseDir === 'string' && threadsBaseDir.trim()) {
    return path.resolve(threadsBaseDir.trim())
  }
  return DEFAULT_THREADS_BASE_DIR
}

function normalizeWorktreeKey(rawPath) {
  const clean = normalizeFsPath(rawPath).replace(/\\/g, '/')
  return clean || ''
}

function clampInt(raw, { min, max, fallback }) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const floored = Math.floor(n)
  if (floored < min) return min
  if (floored > max) return max
  return floored
}

function sanitizeIndexedText(raw, maxLen = 240) {
  const str = String(raw || '').trim()
  if (!str) return ''
  const bounded = str.length > 4096 ? str.slice(0, 4096) : str
  const redacted = redactSecretTokens(bounded)
  const compact = redacted.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  return compact.length > maxLen ? `${compact.slice(0, Math.max(1, maxLen - 1))}…` : compact
}

function isPlainRecord(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const proto = Object.getPrototypeOf(val)
  return proto === Object.prototype || proto === null
}

function isNullableBoundedString(val, maxLen) {
  return val === null || (typeof val === 'string' && val.length <= maxLen)
}

function isBoundedString(val, maxLen) {
  return typeof val === 'string' && val.length <= maxLen
}

function isRedactedString(val) {
  return val === null || val === '' || redactSecretTokens(val) === val
}

/**
 * Strictly validate a cached event record from `.event-index.json` against `ALLOWED_INDEXED_EVENT_FIELDS`,
 * expected field types/bounds, and secret redaction idempotence so tampered, legacy, or unredacted cache
 * entries trigger a clean rebuild from `events.jsonl`.
 */
export function isValidCachedEventRecord(rec, expectedThreadId) {
  if (!isPlainRecord(rec)) return false
  const keys = Object.keys(rec)
  if (keys.length === 0) return false
  for (const k of keys) {
    if (!ALLOWED_INDEXED_EVENT_FIELD_SET.has(k)) return false
  }
  if (typeof rec.seq !== 'number' || !Number.isFinite(rec.seq) || rec.seq < 0) return false
  if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts) || rec.ts < 0) return false
  if (typeof rec.threadId !== 'string' || rec.threadId !== expectedThreadId) return false
  if (!isNullableBoundedString(rec.turnId, 128) || !isRedactedString(rec.turnId)) return false
  if (
    typeof rec.type !== 'string' ||
    rec.type.trim().length === 0 ||
    rec.type.length > 120 ||
    !isRedactedString(rec.type)
  ) {
    return false
  }
  if (!isNullableBoundedString(rec.worktreePath, 1024) || !isRedactedString(rec.worktreePath)) return false
  if (!isBoundedString(rec.worktreeName, 120) || !isRedactedString(rec.worktreeName)) return false
  if (!isBoundedString(rec.agentId, 80) || !isRedactedString(rec.agentId)) return false
  if (!isBoundedString(rec.vendor, 80) || !isRedactedString(rec.vendor)) return false
  if (!isBoundedString(rec.pillKey, 120) || !isRedactedString(rec.pillKey)) return false
  if (!isBoundedString(rec.title, 160) || !isRedactedString(rec.title)) return false
  if (!isBoundedString(rec.status, 60) || !isRedactedString(rec.status)) return false
  if (!isBoundedString(rec.errorPreview, 240) || !isRedactedString(rec.errorPreview)) return false
  if (
    rec.elapsedMs !== null &&
    (typeof rec.elapsedMs !== 'number' || !Number.isFinite(rec.elapsedMs) || rec.elapsedMs < 0)
  ) {
    return false
  }
  return true
}

function compactEventRecord(raw, fallbackThreadId, fallbackSeq) {
  if (!raw || typeof raw !== 'object' || !raw.type) return null
  const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : {}
  const type = sanitizeIndexedText(raw.type, 120)
  if (!type) return null

  const seqNum = Number(raw.seq)
  const seq = Number.isFinite(seqNum) && seqNum >= 0 ? Math.floor(seqNum) : Math.max(0, Math.floor(fallbackSeq || 0))
  const tsNum = Number(raw.ts)
  const ts = Number.isFinite(tsNum) && tsNum >= 0 ? tsNum : 0

  const threadId = String(fallbackThreadId || raw.threadId || '').trim().slice(0, 128)
  if (!threadId) return null
  const turnId = raw.turnId ? sanitizeIndexedText(raw.turnId, 128) || null : null

  const rawWtPath = normalizeWorktreeKey(raw.worktreePath || p.worktreePath || '')
  const redactedWtPath = rawWtPath ? redactSecretTokens(rawWtPath) : ''
  const worktreePath = redactedWtPath ? redactedWtPath.slice(0, 1024) : null
  const rawWtName = String(raw.worktreeName || p.worktreeName || '').trim()
  const worktreeName = sanitizeIndexedText(rawWtName || (worktreePath ? path.basename(worktreePath) : ''), 120)

  const agentId = sanitizeIndexedText(p.agentId || p.fromAgentId || p.brainId || '', 80)
  const vendor = sanitizeIndexedText(p.vendor || p.nextVendor || p.modelProvider || '', 80)
  const pillKey = sanitizeIndexedText(p.pillKey || p.jobId || '', 120)

  const title = sanitizeIndexedText(
    p.title || p.skillName || p.question || p.userText || p.command || '',
    160
  )
  const status = sanitizeIndexedText(p.status || p.verdict || p.reviewVerdict || '', 60)
  const errorPreview = sanitizeIndexedText(
    p.error || p.reason || p.emptyReason || p.failoverNote || '',
    240
  )

  const elapsedNum = Number(p.elapsedMs)
  const elapsedMs = Number.isFinite(elapsedNum) && elapsedNum >= 0 ? Math.round(elapsedNum) : null

  return {
    seq,
    ts,
    threadId,
    turnId,
    type,
    worktreePath,
    worktreeName,
    agentId,
    vendor,
    pillKey,
    title,
    status,
    errorPreview,
    elapsedMs
  }
}

function resolveTailBudgets({
  maxReadBytes = DEFAULT_MAX_READ_BYTES_PER_THREAD,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES
} = {}) {
  return {
    byteBudget: clampInt(maxReadBytes, {
      min: 256,
      max: 16 * 1024 * 1024,
      fallback: DEFAULT_MAX_READ_BYTES_PER_THREAD
    }),
    lineBudget: clampInt(maxLineBytes, {
      min: 256,
      max: 1024 * 1024,
      fallback: DEFAULT_EVENT_INDEX_MAX_LINE_BYTES
    })
  }
}

function sliceTailBufferToLines(buf, bytesRead, { offset, lineBudget, fileSize }) {
  const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead)
  let cursor = 0
  const truncatedHead = offset > 0
  if (truncatedHead) {
    const firstNl = slice.indexOf(0x0a)
    if (firstNl === -1) {
      return { lines: [], truncatedHead: true, skippedOversizedLines: 1, bytesRead, fileSize }
    }
    cursor = firstNl + 1
  }

  const lines = []
  let skippedOversizedLines = 0
  while (cursor < slice.length) {
    let nl = slice.indexOf(0x0a, cursor)
    if (nl === -1) nl = slice.length
    let lineEnd = nl
    if (lineEnd > cursor && slice[lineEnd - 1] === 0x0d) {
      lineEnd -= 1
    }
    const lineLen = lineEnd - cursor
    if (lineLen > 0) {
      if (lineLen > lineBudget) {
        skippedOversizedLines += 1
      } else {
        lines.push(slice.subarray(cursor, lineEnd).toString('utf8'))
      }
    }
    cursor = nl + 1
  }
  return { lines, truncatedHead, skippedOversizedLines, bytesRead, fileSize }
}

/**
 * Bounded tail-chunk line reader for `events.jsonl` (synchronous):
 * Reads at most `maxReadBytes` from the end of the file, drops any partial first line when `offset > 0`,
 * and skips single lines exceeding `maxLineBytes` before decoding UTF-8.
 */
export function readBoundedTailLines(
  eventsPath,
  { maxReadBytes = DEFAULT_MAX_READ_BYTES_PER_THREAD, maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES } = {}
) {
  const { byteBudget, lineBudget } = resolveTailBudgets({ maxReadBytes, maxLineBytes })

  let fd = null
  try {
    fd = fs.openSync(eventsPath, 'r')
    const st = fs.fstatSync(fd)
    const fileSize = Number(st.size) || 0
    if (fileSize <= 0) {
      return { lines: [], truncatedHead: false, skippedOversizedLines: 0, bytesRead: 0, fileSize: 0 }
    }
    const offset = Math.max(0, fileSize - byteBudget)
    const toRead = fileSize - offset
    const buf = Buffer.allocUnsafe(toRead)
    let bytesRead = 0
    while (bytesRead < toRead) {
      const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead)
      if (n <= 0) break
      bytesRead += n
    }
    return sliceTailBufferToLines(buf, bytesRead, { offset, lineBudget, fileSize })
  } catch {
    return { lines: [], truncatedHead: false, skippedOversizedLines: 0, bytesRead: 0, fileSize: 0 }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

async function readBoundedTailLinesAsync(
  eventsPath,
  { maxReadBytes = DEFAULT_MAX_READ_BYTES_PER_THREAD, maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES } = {}
) {
  const { byteBudget, lineBudget } = resolveTailBudgets({ maxReadBytes, maxLineBytes })

  let fh = null
  try {
    fh = await fsp.open(eventsPath, 'r')
    const st = await fh.stat()
    const fileSize = Number(st.size) || 0
    if (fileSize <= 0) {
      return { lines: [], truncatedHead: false, skippedOversizedLines: 0, bytesRead: 0, fileSize: 0 }
    }
    const offset = Math.max(0, fileSize - byteBudget)
    const toRead = fileSize - offset
    const buf = Buffer.allocUnsafe(toRead)
    let bytesRead = 0
    while (bytesRead < toRead) {
      const res = await fh.read(buf, bytesRead, toRead - bytesRead, offset + bytesRead)
      if (!res || res.bytesRead <= 0) break
      bytesRead += res.bytesRead
    }
    return sliceTailBufferToLines(buf, bytesRead, { offset, lineBudget, fileSize })
  } catch {
    return { lines: [], truncatedHead: false, skippedOversizedLines: 0, bytesRead: 0, fileSize: 0 }
  } finally {
    if (fh !== null) {
      try {
        await fh.close()
      } catch {
        // ignore close error
      }
    }
  }
}

function parseEventsFromLines(lines, dirName, maxEntriesPerThread) {
  const ring = []
  let totalParsed = 0
  let lineIdx = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    lineIdx += 1
    try {
      const obj = JSON.parse(trimmed)
      const compact = compactEventRecord(obj, dirName, lineIdx)
      if (compact) {
        totalParsed += 1
        if (ring.length < maxEntriesPerThread) {
          ring.push(compact)
        } else {
          ring[(totalParsed - 1) % maxEntriesPerThread] = compact
        }
      }
    } catch {
      // Skip malformed/truncated lines safely without failing the index rebuild
    }
  }
  let events
  if (totalParsed <= maxEntriesPerThread) {
    events = ring
  } else {
    const start = totalParsed % maxEntriesPerThread
    events = [...ring.slice(start), ...ring.slice(0, start)]
  }
  return {
    totalEvents: totalParsed,
    events
  }
}

function parseThreadEventsJsonl(eventsPath, dirName, maxEntriesPerThread, { maxReadBytes, maxLineBytes } = {}) {
  const { lines } = readBoundedTailLines(eventsPath, { maxReadBytes, maxLineBytes })
  return parseEventsFromLines(lines, dirName, maxEntriesPerThread)
}

async function parseThreadEventsJsonlAsync(eventsPath, dirName, maxEntriesPerThread, { maxReadBytes, maxLineBytes } = {}) {
  const { lines } = await readBoundedTailLinesAsync(eventsPath, { maxReadBytes, maxLineBytes })
  return parseEventsFromLines(lines, dirName, maxEntriesPerThread)
}

function parseIndexCacheRaw(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== EVENT_INDEX_VERSION ||
      !parsed.threads ||
      typeof parsed.threads !== 'object' ||
      Array.isArray(parsed.threads)
    ) {
      return { valid: false, corrupt: true, threads: {} }
    }
    return { valid: true, corrupt: false, threads: parsed.threads }
  } catch {
    return { valid: false, corrupt: true, threads: {} }
  }
}

function loadExistingIndexCache(indexPath) {
  try {
    const lst = fs.lstatSync(indexPath)
    if (!lst.isFile() || lst.isSymbolicLink()) {
      return { valid: false, corrupt: false, threads: {} }
    }
  } catch {
    return { valid: false, corrupt: false, threads: {} }
  }

  try {
    return parseIndexCacheRaw(fs.readFileSync(indexPath, 'utf8'))
  } catch {
    return { valid: false, corrupt: true, threads: {} }
  }
}

async function loadExistingIndexCacheAsync(indexPath) {
  try {
    const lst = await fsp.lstat(indexPath)
    if (!lst.isFile() || lst.isSymbolicLink()) {
      return { valid: false, corrupt: false, threads: {} }
    }
  } catch {
    return { valid: false, corrupt: false, threads: {} }
  }

  try {
    const raw = await fsp.readFile(indexPath, 'utf8')
    return parseIndexCacheRaw(raw)
  } catch {
    return { valid: false, corrupt: true, threads: {} }
  }
}

function isSecurityBlockType(type) {
  const t = String(type || '').toLowerCase()
  return t.startsWith('security.') && t.includes('blocked')
}

export function getCrossThreadEventIndexPath(threadsBaseDir = DEFAULT_THREADS_BASE_DIR) {
  return path.join(resolveThreadsBaseDir(threadsBaseDir), EVENT_INDEX_FILENAME)
}

function resolveRefreshParams({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread = DEFAULT_MAX_READ_BYTES_PER_THREAD,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES
} = {}) {
  const baseDir = resolveThreadsBaseDir(threadsBaseDir)
  return {
    baseDir,
    indexPath: path.join(baseDir, EVENT_INDEX_FILENAME),
    boundedMaxEntries: clampInt(maxEntriesPerThread, {
      min: 1,
      max: 5000,
      fallback: DEFAULT_MAX_ENTRIES_PER_THREAD
    }),
    boundedMaxReadBytes: clampInt(maxReadBytesPerThread, {
      min: 256,
      max: 16 * 1024 * 1024,
      fallback: DEFAULT_MAX_READ_BYTES_PER_THREAD
    }),
    boundedMaxLineBytes: clampInt(maxLineBytes, {
      min: 256,
      max: 1024 * 1024,
      fallback: DEFAULT_EVENT_INDEX_MAX_LINE_BYTES
    })
  }
}

function prepareRefreshContext(opts = {}) {
  const params = resolveRefreshParams(opts)
  let baseExists = false
  try {
    const baseStat = fs.lstatSync(params.baseDir)
    baseExists = baseStat.isDirectory() && !baseStat.isSymbolicLink()
  } catch {
    baseExists = false
  }
  return { ...params, baseExists }
}

async function prepareRefreshContextAsync(opts = {}) {
  const params = resolveRefreshParams(opts)
  let baseExists = false
  try {
    const baseStat = await fsp.lstat(params.baseDir)
    baseExists = baseStat.isDirectory() && !baseStat.isSymbolicLink()
  } catch {
    baseExists = false
  }
  return { ...params, baseExists }
}

function buildEmptyRefreshResult(indexPath) {
  return {
    ok: true,
    indexPath,
    threadsScanned: 0,
    threadsRebuilt: 0,
    prunedThreads: 0,
    persisted: false,
    rebuiltFromCorrupt: false,
    index: {
      version: EVENT_INDEX_VERSION,
      updatedAt: Date.now(),
      threads: {}
    }
  }
}

function listScannableThreadCandidates(baseDir) {
  let dirEntries = []
  try {
    dirEntries = fs.readdirSync(baseDir, { withFileTypes: true })
  } catch {
    return []
  }

  const candidates = []
  for (const dirent of dirEntries) {
    const name = dirent?.name || ''
    if (!name || name.startsWith('.')) continue
    if (dirent.isSymbolicLink()) continue

    const threadDir = path.join(baseDir, name)
    let dirLstat = null
    try {
      dirLstat = fs.lstatSync(threadDir)
    } catch {
      continue
    }
    if (!dirLstat.isDirectory() || dirLstat.isSymbolicLink()) continue

    const eventsPath = path.join(threadDir, 'events.jsonl')
    let evLstat = null
    try {
      evLstat = fs.lstatSync(eventsPath)
    } catch {
      continue
    }
    if (!evLstat.isFile() || evLstat.isSymbolicLink()) continue

    candidates.push({
      name,
      eventsPath,
      mtimeMs: Number(evLstat.mtimeMs),
      size: Number(evLstat.size)
    })
  }
  return candidates
}

async function listScannableThreadCandidatesAsync(baseDir) {
  let dirEntries = []
  try {
    dirEntries = await fsp.readdir(baseDir, { withFileTypes: true })
  } catch {
    return []
  }

  const candidates = []
  for (const dirent of dirEntries) {
    const name = dirent?.name || ''
    if (!name || name.startsWith('.')) continue
    if (dirent.isSymbolicLink()) continue

    const threadDir = path.join(baseDir, name)
    let dirLstat = null
    try {
      dirLstat = await fsp.lstat(threadDir)
    } catch {
      continue
    }
    if (!dirLstat.isDirectory() || dirLstat.isSymbolicLink()) continue

    const eventsPath = path.join(threadDir, 'events.jsonl')
    let evLstat = null
    try {
      evLstat = await fsp.lstat(eventsPath)
    } catch {
      continue
    }
    if (!evLstat.isFile() || evLstat.isSymbolicLink()) continue

    candidates.push({
      name,
      eventsPath,
      mtimeMs: Number(evLstat.mtimeMs),
      size: Number(evLstat.size)
    })
  }
  return candidates
}

function isValidCachedThreadEntry(
  prev,
  name,
  mtimeMs,
  size,
  boundedMaxEntries,
  boundedMaxReadBytes,
  boundedMaxLineBytes
) {
  if (!isPlainRecord(prev)) return false
  if (prev.threadId !== name) return false
  if (Number(prev.mtimeMs) !== mtimeMs || Number(prev.size) !== size) return false
  if (!Array.isArray(prev.events) || prev.events.length > boundedMaxEntries) return false
  if (prev.maxEntriesPerThread !== undefined && Number(prev.maxEntriesPerThread) !== boundedMaxEntries) {
    return false
  }
  const prevReadBytes =
    prev.maxReadBytesPerThread === undefined
      ? DEFAULT_MAX_READ_BYTES_PER_THREAD
      : Number(prev.maxReadBytesPerThread)
  if (prevReadBytes !== boundedMaxReadBytes) return false
  const prevLineBytes =
    prev.maxLineBytes === undefined
      ? DEFAULT_EVENT_INDEX_MAX_LINE_BYTES
      : Number(prev.maxLineBytes)
  if (prevLineBytes !== boundedMaxLineBytes) return false
  return prev.events.every((rec) => isValidCachedEventRecord(rec, name))
}

function buildThreadEntry(name, mtimeMs, size, parsed, { boundedMaxEntries, boundedMaxReadBytes, boundedMaxLineBytes }) {
  const { totalEvents, events } = parsed
  let lastTs = 0
  for (const ev of events) {
    if (Number(ev.ts) > lastTs) lastTs = Number(ev.ts)
  }
  return {
    threadId: name,
    mtimeMs,
    size,
    totalEvents,
    storedEvents: events.length,
    maxEntriesPerThread: boundedMaxEntries,
    maxReadBytesPerThread: boundedMaxReadBytes,
    maxLineBytes: boundedMaxLineBytes,
    lastTs,
    events
  }
}

function refreshThreadCandidate(candidate, cachedThreads, ctx) {
  const { name, eventsPath, mtimeMs, size } = candidate
  const prev = Object.prototype.hasOwnProperty.call(cachedThreads, name) ? cachedThreads[name] : null

  if (
    isValidCachedThreadEntry(
      prev,
      name,
      mtimeMs,
      size,
      ctx.boundedMaxEntries,
      ctx.boundedMaxReadBytes,
      ctx.boundedMaxLineBytes
    )
  ) {
    return { entry: prev, rebuilt: false }
  }

  const parsed = parseThreadEventsJsonl(eventsPath, name, ctx.boundedMaxEntries, {
    maxReadBytes: ctx.boundedMaxReadBytes,
    maxLineBytes: ctx.boundedMaxLineBytes
  })
  return {
    rebuilt: true,
    entry: buildThreadEntry(name, mtimeMs, size, parsed, ctx)
  }
}

async function refreshThreadCandidateAsync(candidate, cachedThreads, ctx) {
  const { name, eventsPath, mtimeMs, size } = candidate
  const prev = Object.prototype.hasOwnProperty.call(cachedThreads, name) ? cachedThreads[name] : null

  if (
    isValidCachedThreadEntry(
      prev,
      name,
      mtimeMs,
      size,
      ctx.boundedMaxEntries,
      ctx.boundedMaxReadBytes,
      ctx.boundedMaxLineBytes
    )
  ) {
    return { entry: prev, rebuilt: false }
  }

  const parsed = await parseThreadEventsJsonlAsync(eventsPath, name, ctx.boundedMaxEntries, {
    maxReadBytes: ctx.boundedMaxReadBytes,
    maxLineBytes: ctx.boundedMaxLineBytes
  })
  return {
    rebuilt: true,
    entry: buildThreadEntry(name, mtimeMs, size, parsed, ctx)
  }
}

function buildFinalizedIndexState({ cached, nextThreads, dirty }) {
  let prunedThreads = 0
  let isDirty = dirty
  for (const oldKey of Object.keys(cached.threads)) {
    if (!Object.prototype.hasOwnProperty.call(nextThreads, oldKey)) {
      prunedThreads += 1
      isDirty = true
    }
  }
  const indexObj = {
    version: EVENT_INDEX_VERSION,
    updatedAt: Date.now(),
    threads: nextThreads
  }
  return { prunedThreads, isDirty, indexObj }
}

async function writeFileAtomicPrivateAsync(filePath, content) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  let fh = null
  try {
    fh = await fsp.open(tmpPath, 'wx', 0o600)
    await fh.writeFile(content, 'utf8')
    try {
      await fh.chmod(0o600)
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    await fh.close()
    fh = null
    await fsp.rename(tmpPath, filePath)
  } catch (err) {
    if (fh !== null) {
      try {
        await fh.close()
      } catch {
        // ignore
      }
    }
    try {
      await fsp.unlink(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

function finalizeRefreshResult({ indexPath, cached, nextThreads, threadsScanned, threadsRebuilt, dirty, persist }) {
  const { prunedThreads, isDirty, indexObj } = buildFinalizedIndexState({ cached, nextThreads, dirty })

  let persisted = false
  if (persist !== false && isDirty) {
    try {
      writeFileAtomicPrivate(indexPath, `${JSON.stringify(indexObj)}\n`, { dirMode: 0o700 })
      persisted = true
    } catch {
      // Fail-open when threadsBaseDir is read-only or restricted
      persisted = false
    }
  }

  return {
    ok: true,
    indexPath,
    threadsScanned,
    threadsRebuilt,
    prunedThreads,
    persisted,
    rebuiltFromCorrupt: cached.corrupt,
    index: indexObj
  }
}

async function finalizeRefreshResultAsync({ indexPath, cached, nextThreads, threadsScanned, threadsRebuilt, dirty, persist }) {
  const { prunedThreads, isDirty, indexObj } = buildFinalizedIndexState({ cached, nextThreads, dirty })

  let persisted = false
  if (persist !== false && isDirty) {
    try {
      await writeFileAtomicPrivateAsync(indexPath, `${JSON.stringify(indexObj)}\n`)
      persisted = true
    } catch {
      // Fail-open when threadsBaseDir is read-only or restricted
      persisted = false
    }
  }

  return {
    ok: true,
    indexPath,
    threadsScanned,
    threadsRebuilt,
    prunedThreads,
    persisted,
    rebuiltFromCorrupt: cached.corrupt,
    index: indexObj
  }
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Incrementally refresh the read-only cross-thread event index from per-thread `events.jsonl` files.
 */
export function refreshCrossThreadEventIndex({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread = DEFAULT_MAX_READ_BYTES_PER_THREAD,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  const ctx = prepareRefreshContext({
    threadsBaseDir,
    maxEntriesPerThread,
    maxReadBytesPerThread,
    maxLineBytes
  })
  if (!ctx.baseExists) return buildEmptyRefreshResult(ctx.indexPath)

  const cached = loadExistingIndexCache(ctx.indexPath)
  const candidates = listScannableThreadCandidates(ctx.baseDir)
  const nextThreads = {}
  let threadsRebuilt = 0
  let dirty = cached.corrupt || !cached.valid

  for (const candidate of candidates) {
    const res = refreshThreadCandidate(candidate, cached.threads, ctx)
    nextThreads[candidate.name] = res.entry
    if (res.rebuilt) {
      threadsRebuilt += 1
      dirty = true
    }
  }

  return finalizeRefreshResult({
    indexPath: ctx.indexPath,
    cached,
    nextThreads,
    threadsScanned: candidates.length,
    threadsRebuilt,
    dirty,
    persist
  })
}

/**
 * Truly non-blocking async refresh: yields before performing any filesystem I/O, uses `fs/promises`
 * throughout (cache load, candidate scan, bounded tail read, atomic persistence), and yields
 * cooperatively before every thread so neither single-thread nor multi-thread refreshes starve the
 * Orca plugin event loop.
 */
export async function refreshCrossThreadEventIndexAsync({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread = DEFAULT_MAX_READ_BYTES_PER_THREAD,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  // Yield immediately before any I/O so callers observe 0 synchronous fs operations before promise return
  await yieldToEventLoop()

  const ctx = await prepareRefreshContextAsync({
    threadsBaseDir,
    maxEntriesPerThread,
    maxReadBytesPerThread,
    maxLineBytes
  })
  if (!ctx.baseExists) return buildEmptyRefreshResult(ctx.indexPath)

  const cached = await loadExistingIndexCacheAsync(ctx.indexPath)
  const candidates = await listScannableThreadCandidatesAsync(ctx.baseDir)
  const nextThreads = {}
  let threadsRebuilt = 0
  let dirty = cached.corrupt || !cached.valid

  for (let i = 0; i < candidates.length; i += 1) {
    await yieldToEventLoop()
    const candidate = candidates[i]
    const res = await refreshThreadCandidateAsync(candidate, cached.threads, ctx)
    nextThreads[candidate.name] = res.entry
    if (res.rebuilt) {
      threadsRebuilt += 1
      dirty = true
    }
  }

  return finalizeRefreshResultAsync({
    indexPath: ctx.indexPath,
    cached,
    nextThreads,
    threadsScanned: candidates.length,
    threadsRebuilt,
    dirty,
    persist
  })
}

function executeCrossThreadQuery(
  refreshed,
  {
    types = null,
    worktreePath = null,
    repoQuery = null,
    agentId = null,
    threadId = null,
    sinceTs = null,
    untilTs = null,
    limit = DEFAULT_QUERY_LIMIT
  } = {}
) {
  const rawTypes = Array.isArray(types)
    ? types
    : typeof types === 'string' && types.trim()
      ? types.split(',')
      : []
  const typeList = rawTypes.map((t) => String(t || '').trim()).filter(Boolean)
  const typeSet = typeList.length > 0 ? new Set(typeList) : null

  const normWorktreePath = worktreePath ? normalizeWorktreeKey(worktreePath) : ''
  const normRepoQuery = typeof repoQuery === 'string' && repoQuery.trim() ? repoQuery.trim().toLowerCase() : ''
  const normAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim().toLowerCase() : ''
  const normThreadId = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : ''

  const hasSince = sinceTs !== null && sinceTs !== undefined && sinceTs !== '' && Number.isFinite(Number(sinceTs))
  const sinceBound = hasSince ? Number(sinceTs) : null
  const hasUntil = untilTs !== null && untilTs !== undefined && untilTs !== '' && Number.isFinite(Number(untilTs))
  const untilBound = hasUntil ? Number(untilTs) : null

  const cappedLimit = clampInt(limit, { min: 1, max: MAX_QUERY_LIMIT, fallback: DEFAULT_QUERY_LIMIT })

  const matched = []
  const byType = {}
  const byRepo = {}
  const byAgent = {}
  let failedSteps = 0
  let stalledJobs = 0
  let idlePollingEvents = 0
  let securityBlocks = 0

  for (const [dirName, entry] of Object.entries(refreshed.index.threads || {})) {
    const evList = Array.isArray(entry?.events) ? entry.events : []
    for (const ev of evList) {
      if (!ev || typeof ev !== 'object') continue

      if (normThreadId && ev.threadId !== normThreadId && dirName !== normThreadId) continue
      if (typeSet && !typeSet.has(ev.type)) continue

      if (normWorktreePath) {
        const evWt = normalizeWorktreeKey(ev.worktreePath || '')
        if (!evWt || evWt !== normWorktreePath) continue
      }

      if (normRepoQuery) {
        const nameLower = String(ev.worktreeName || '').toLowerCase()
        const pathLower = String(ev.worktreePath || '').toLowerCase()
        if (!nameLower.includes(normRepoQuery) && !pathLower.includes(normRepoQuery)) continue
      }

      if (normAgentId) {
        if (String(ev.agentId || '').trim().toLowerCase() !== normAgentId) continue
      }

      const evTs = Number(ev.ts || 0)
      if (sinceBound !== null && evTs < sinceBound) continue
      if (untilBound !== null && evTs > untilBound) continue

      matched.push(ev)

      byType[ev.type] = (byType[ev.type] || 0) + 1
      const repoKey = ev.worktreeName || (ev.worktreePath ? path.basename(ev.worktreePath) : '') || '(unscoped)'
      byRepo[repoKey] = (byRepo[repoKey] || 0) + 1
      const agentKey = String(ev.agentId || '').trim().toLowerCase()
      if (agentKey) {
        byAgent[agentKey] = (byAgent[agentKey] || 0) + 1
      }

      if (ev.type === 'step.failed') failedSteps += 1
      else if (ev.type === 'job.stalled') stalledJobs += 1
      else if (ev.type === 'job.idle_polling_detected') idlePollingEvents += 1
      if (isSecurityBlockType(ev.type)) securityBlocks += 1
    }
  }

  matched.sort((a, b) => {
    const dt = Number(b.ts || 0) - Number(a.ts || 0)
    if (dt !== 0) return dt
    const ds = Number(b.seq || 0) - Number(a.seq || 0)
    if (ds !== 0) return ds
    return String(a.threadId || '').localeCompare(String(b.threadId || ''))
  })

  return {
    ok: true,
    indexPath: refreshed.indexPath,
    threadsScanned: refreshed.threadsScanned,
    threadsRebuilt: refreshed.threadsRebuilt,
    totalMatched: matched.length,
    events: matched.slice(0, cappedLimit),
    stats: {
      byType,
      byRepo,
      byAgent,
      failedSteps,
      stalledJobs,
      idlePollingEvents,
      securityBlocks
    }
  }
}

/**
 * Query and aggregate events across all threads using the incremental cross-thread index (synchronous).
 */
export function queryCrossThreadEvents({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  types = null,
  worktreePath = null,
  repoQuery = null,
  agentId = null,
  threadId = null,
  sinceTs = null,
  untilTs = null,
  limit = DEFAULT_QUERY_LIMIT,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread = DEFAULT_MAX_READ_BYTES_PER_THREAD,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  const refreshed = refreshCrossThreadEventIndex({
    threadsBaseDir,
    maxEntriesPerThread,
    maxReadBytesPerThread,
    maxLineBytes,
    persist
  })
  return executeCrossThreadQuery(refreshed, {
    types,
    worktreePath,
    repoQuery,
    agentId,
    threadId,
    sinceTs,
    untilTs,
    limit
  })
}

/**
 * Async non-blocking variant of `queryCrossThreadEvents` that yields to the event loop between
 * threads during refresh.
 */
export async function queryCrossThreadEventsAsync({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  types = null,
  worktreePath = null,
  repoQuery = null,
  agentId = null,
  threadId = null,
  sinceTs = null,
  untilTs = null,
  limit = DEFAULT_QUERY_LIMIT,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread = DEFAULT_MAX_READ_BYTES_PER_THREAD,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  const refreshed = await refreshCrossThreadEventIndexAsync({
    threadsBaseDir,
    maxEntriesPerThread,
    maxReadBytesPerThread,
    maxLineBytes,
    persist
  })
  return executeCrossThreadQuery(refreshed, {
    types,
    worktreePath,
    repoQuery,
    agentId,
    threadId,
    sinceTs,
    untilTs,
    limit
  })
}
