/**
 * worker/orchestrator/event-index-store.mjs — Pure-Node Incremental Read-Only Cross-Thread Event Index (v12.4 / v17.3)
 *
 * Truth Source:
 *   Per-thread `events.jsonl` (or `events/manifest.json` + `seg-*.jsonl[.gz]`) under `threadsBaseDir`
 *   (`~/.conductor/threads/<threadId>/...`) are ALWAYS the single source of truth. Both per-thread
 *   `<threadDir>/events/index.json` sidecar cursors and the global `.event-index.json` projection are
 *   strictly derived, read-only, private (`0o600`), atomically persisted caches.
 *
 * Design Invariants:
 *   - Pure Node.js 20/22+ ESM, zero runtime npm dependencies, zero intra-domain cycles.
 *   - Default path delegates per-thread refreshes to `event-sidecar-index.mjs` incremental forward
 *     cursor reads (256 KiB chunks, zero 1 MiB blind spot on large threads like 2.3 MB+).
 *   - Explicit `maxReadBytesPerThread` preserves bounded tail-read semantics via `readBoundedTailLines`.
 *   - Incremental `(mtimeMs, size)` global cache: unchanged threads incur zero re-parse; deleted threads
 *     are pruned automatically; corrupt/tampered `.event-index.json` entries force a clean rebuild.
 *   - Traversal safety: skips hidden/dot entries and symlinks for thread dirs, logs, sidecars, and cache.
 *   - Secret hygiene: redacts secret-like patterns across all indexed textual fields via `redactSecretTokens`.
 *   - Fail-open persistence: read-only `threadsBaseDir` still returns full query results without throwing.
 *   - Async path performs zero synchronous filesystem I/O.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizeFsPath, writeFileAtomicPrivate } from './event-log-store.mjs'
import {
  ALLOWED_INDEXED_EVENT_FIELDS,
  compactIndexedEventRecord,
  getThreadSidecarIndexPath,
  isValidCachedEventRecord,
  loadThreadSidecarIndex,
  lookupThreadSparseOffset,
  refreshThreadSidecarIndex,
  refreshThreadSidecarIndexAsync,
  writeFileAtomicPrivateAsync
} from './event-sidecar-index.mjs'

export {
  ALLOWED_INDEXED_EVENT_FIELDS,
  getThreadSidecarIndexPath,
  isValidCachedEventRecord,
  loadThreadSidecarIndex,
  lookupThreadSparseOffset,
  refreshThreadSidecarIndex,
  refreshThreadSidecarIndexAsync
}

export const EVENT_INDEX_VERSION = 2
export const EVENT_INDEX_FILENAME = '.event-index.json'
export const DEFAULT_MAX_ENTRIES_PER_THREAD = 500
export const DEFAULT_QUERY_LIMIT = 50
export const MAX_QUERY_LIMIT = 200
export const DEFAULT_MAX_READ_BYTES_PER_THREAD = 1_048_576
export const DEFAULT_EVENT_INDEX_MAX_LINE_BYTES = 65_536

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

function isPlainRecord(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const proto = Object.getPrototypeOf(val)
  return proto === Object.prototype || proto === null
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
      const compact = compactIndexedEventRecord(obj, dirName, lineIdx)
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
  maxReadBytesPerThread,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  const baseDir = resolveThreadsBaseDir(threadsBaseDir)
  const useTailCap = maxReadBytesPerThread !== undefined && maxReadBytesPerThread !== null
  return {
    baseDir,
    indexPath: path.join(baseDir, EVENT_INDEX_FILENAME),
    persist: persist !== false,
    useTailCap,
    boundedMaxEntries: clampInt(maxEntriesPerThread, {
      min: 1,
      max: 5000,
      fallback: DEFAULT_MAX_ENTRIES_PER_THREAD
    }),
    boundedMaxReadBytes: clampInt(
      useTailCap ? maxReadBytesPerThread : DEFAULT_MAX_READ_BYTES_PER_THREAD,
      {
        min: 256,
        max: 16 * 1024 * 1024,
        fallback: DEFAULT_MAX_READ_BYTES_PER_THREAD
      }
    ),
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

function probeSegmentedSignatureSync(threadDir) {
  const manifestPath = path.join(threadDir, 'events', 'manifest.json')
  try {
    const eventsSt = fs.lstatSync(path.join(threadDir, 'events'))
    if (!eventsSt.isDirectory() || eventsSt.isSymbolicLink()) return null
    const mSt = fs.lstatSync(manifestPath)
    if (!mSt.isFile() || mSt.isSymbolicLink()) return null
    let mtimeMs = Number(mSt.mtimeMs)
    let size = Number(mSt.size)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.segments)) return null
    if (manifest.segments.length > 0) {
      const last = manifest.segments[manifest.segments.length - 1]
      const fileName =
        last?.compressed && !String(last.file || '').endsWith('.gz') ? `${last.file}.gz` : String(last?.file || '')
      if (fileName && !fileName.includes('/') && !fileName.includes('\\') && !fileName.includes('..')) {
        try {
          const sSt = fs.lstatSync(path.join(threadDir, 'events', fileName))
          if (sSt.isFile() && !sSt.isSymbolicLink()) {
            mtimeMs = Math.max(mtimeMs, Number(sSt.mtimeMs))
            size += Number(sSt.size)
          }
        } catch {
          // ignore missing tail segment
        }
      }
    }
    return { sourceMode: 'segmented', eventsPath: manifestPath, mtimeMs, size }
  } catch {
    return null
  }
}

async function probeSegmentedSignatureAsync(threadDir) {
  const manifestPath = path.join(threadDir, 'events', 'manifest.json')
  try {
    const eventsSt = await fsp.lstat(path.join(threadDir, 'events'))
    if (!eventsSt.isDirectory() || eventsSt.isSymbolicLink()) return null
    const mSt = await fsp.lstat(manifestPath)
    if (!mSt.isFile() || mSt.isSymbolicLink()) return null
    let mtimeMs = Number(mSt.mtimeMs)
    let size = Number(mSt.size)
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.segments)) return null
    if (manifest.segments.length > 0) {
      const last = manifest.segments[manifest.segments.length - 1]
      const fileName =
        last?.compressed && !String(last.file || '').endsWith('.gz') ? `${last.file}.gz` : String(last?.file || '')
      if (fileName && !fileName.includes('/') && !fileName.includes('\\') && !fileName.includes('..')) {
        try {
          const sSt = await fsp.lstat(path.join(threadDir, 'events', fileName))
          if (sSt.isFile() && !sSt.isSymbolicLink()) {
            mtimeMs = Math.max(mtimeMs, Number(sSt.mtimeMs))
            size += Number(sSt.size)
          }
        } catch {
          // ignore missing tail segment
        }
      }
    }
    return { sourceMode: 'segmented', eventsPath: manifestPath, mtimeMs, size }
  } catch {
    return null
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

    const segSig = probeSegmentedSignatureSync(threadDir)
    if (segSig) {
      candidates.push({ name, threadDir, ...segSig })
      continue
    }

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
      threadDir,
      sourceMode: 'legacy',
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

    const segSig = await probeSegmentedSignatureAsync(threadDir)
    if (segSig) {
      candidates.push({ name, threadDir, ...segSig })
      continue
    }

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
      threadDir,
      sourceMode: 'legacy',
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
  const { name, threadDir, sourceMode, eventsPath, mtimeMs, size } = candidate
  const hasPrev = Object.prototype.hasOwnProperty.call(cachedThreads, name)
  const prev = hasPrev ? cachedThreads[name] : null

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

  if (ctx.useTailCap && sourceMode === 'legacy') {
    const { lines } = readBoundedTailLines(eventsPath, {
      maxReadBytes: ctx.boundedMaxReadBytes,
      maxLineBytes: ctx.boundedMaxLineBytes
    })
    const parsed = parseEventsFromLines(lines, name, ctx.boundedMaxEntries)
    return {
      rebuilt: true,
      entry: buildThreadEntry(name, mtimeMs, size, parsed, ctx)
    }
  }

  const tamperedSameStat =
    hasPrev && prev !== null && Number(prev.size) === size && Number(prev.mtimeMs) === mtimeMs
  const sidecarRes = refreshThreadSidecarIndex(threadDir, {
    threadId: name,
    maxEntriesPerThread: ctx.boundedMaxEntries,
    maxLineBytes: ctx.boundedMaxLineBytes,
    persist: ctx.persist,
    forceRebuild: tamperedSameStat
  })
  const sidecar = sidecarRes?.sidecar
  const parsed = sidecar
    ? { totalEvents: sidecar.totalEvents, events: sidecar.recentEvents }
    : { totalEvents: 0, events: [] }
  return {
    rebuilt: true,
    entry: buildThreadEntry(name, mtimeMs, size, parsed, ctx)
  }
}

async function refreshThreadCandidateAsync(candidate, cachedThreads, ctx) {
  const { name, threadDir, sourceMode, eventsPath, mtimeMs, size } = candidate
  const hasPrev = Object.prototype.hasOwnProperty.call(cachedThreads, name)
  const prev = hasPrev ? cachedThreads[name] : null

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

  if (ctx.useTailCap && sourceMode === 'legacy') {
    const { lines } = await readBoundedTailLinesAsync(eventsPath, {
      maxReadBytes: ctx.boundedMaxReadBytes,
      maxLineBytes: ctx.boundedMaxLineBytes
    })
    const parsed = parseEventsFromLines(lines, name, ctx.boundedMaxEntries)
    return {
      rebuilt: true,
      entry: buildThreadEntry(name, mtimeMs, size, parsed, ctx)
    }
  }

  const tamperedSameStat =
    hasPrev && prev !== null && Number(prev.size) === size && Number(prev.mtimeMs) === mtimeMs
  const sidecarRes = await refreshThreadSidecarIndexAsync(threadDir, {
    threadId: name,
    maxEntriesPerThread: ctx.boundedMaxEntries,
    maxLineBytes: ctx.boundedMaxLineBytes,
    persist: ctx.persist,
    forceRebuild: tamperedSameStat
  })
  const sidecar = sidecarRes?.sidecar
  const parsed = sidecar
    ? { totalEvents: sidecar.totalEvents, events: sidecar.recentEvents }
    : { totalEvents: 0, events: [] }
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

function finalizeRefreshResult({ indexPath, cached, nextThreads, threadsScanned, threadsRebuilt, dirty, persist }) {
  const { prunedThreads, isDirty, indexObj } = buildFinalizedIndexState({ cached, nextThreads, dirty })

  let persisted = false
  if (persist !== false && isDirty) {
    try {
      writeFileAtomicPrivate(indexPath, `${JSON.stringify(indexObj)}\n`, { dirMode: 0o700, rejectSymlink: true })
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
 * Incrementally refresh the read-only cross-thread event index and per-thread sidecar cursors.
 */
export function refreshCrossThreadEventIndex({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  const ctx = prepareRefreshContext({
    threadsBaseDir,
    maxEntriesPerThread,
    maxReadBytesPerThread,
    maxLineBytes,
    persist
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
    persist: ctx.persist
  })
}

/**
 * Truly non-blocking async refresh: yields before performing any filesystem I/O, uses `fs/promises`
 * throughout, and yields cooperatively before every thread.
 */
export async function refreshCrossThreadEventIndexAsync({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  maxEntriesPerThread = DEFAULT_MAX_ENTRIES_PER_THREAD,
  maxReadBytesPerThread,
  maxLineBytes = DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  persist = true
} = {}) {
  await yieldToEventLoop()

  const ctx = await prepareRefreshContextAsync({
    threadsBaseDir,
    maxEntriesPerThread,
    maxReadBytesPerThread,
    maxLineBytes,
    persist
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
    persist: ctx.persist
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
  maxReadBytesPerThread,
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
  maxReadBytesPerThread,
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
