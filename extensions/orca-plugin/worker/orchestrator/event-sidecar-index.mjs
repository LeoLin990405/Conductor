/**
 * worker/orchestrator/event-sidecar-index.mjs — Per-Thread Sidecar Cursor Index (v17.3 / 3FS)
 *
 * Truth source: `<threadDir>/events.jsonl` (legacy) or `events/manifest.json` + `seg-*.jsonl[.gz]`
 * (segmented). `<threadDir>/events/index.json` is a strictly derived, `0o600`, symlink-safe,
 * atomically written incremental cursor cache.
 *
 * Invariants:
 *   - Pure Node.js 20+ ESM, zero runtime npm deps, zero intra-domain cycles.
 *   - Bounded 256 KiB forward chunk reads: NEVER drops historical events > 1 MiB.
 *   - Partial trailing newline: commits `lastIndexedOffset` only through last complete `\n`.
 *   - Truncation/rewrite check: `headHash` (sha256 of first min(committed, 512) bytes).
 *   - Fail-open on corrupt/tampered sidecar or read-only dir; async path uses zero sync fs I/O.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

import { redactSecretTokens } from '../knowledge/index.mjs'
import { normalizeFsPath, writeFileAtomicPrivate } from './event-log-store.mjs'

const gunzipAsync = promisify(zlib.gunzip)

export const SIDECAR_INDEX_VERSION = 1
export const SIDECAR_INDEX_FILENAME = 'index.json'
export const EVENTS_SUBDIR = 'events'
export const MANIFEST_FILENAME = 'manifest.json'
export const HEAD_HASH_BYTES = 512
export const DEFAULT_CHUNK_BYTES = 262_144
export const DEFAULT_SIDECAR_SPARSE_STRIDE = 32
export const DEFAULT_MAX_RECENT_EVENTS = 500
export const DEFAULT_SIDECAR_MAX_LINE_BYTES = 65_536
const MAX_SPARSE_OFFSETS = 4096

export const ALLOWED_INDEXED_EVENT_FIELDS = Object.freeze([
  'seq', 'ts', 'threadId', 'turnId', 'type', 'worktreePath', 'worktreeName',
  'agentId', 'vendor', 'pillKey', 'title', 'status', 'errorPreview', 'elapsedMs'
])

const ALLOWED_EVENT_FIELD_SET = new Set(ALLOWED_INDEXED_EVENT_FIELDS)
const ALLOWED_SIDECAR_FIELDS = new Set([
  'version', 'threadId', 'sourceMode', 'lastIndexedSeg', 'lastIndexedOffset', 'fileSize',
  'headHash', 'totalEvents', 'typeCounts', 'lastErrorAt', 'maxEntriesPerThread',
  'maxLineBytes', 'sparseStride', 'sparseOffsets', 'recentEvents', 'updatedAt'
])
const ALLOWED_SPARSE_FIELDS = new Set(['seq', 'ts', 'byteOffset', 'lineLen', 'type'])

const clampInt = (raw, min, max, fallback) => {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
}
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
const isNonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isStr = (v, max) => typeof v === 'string' && v.length <= max
const isNullStr = (v, max) => v === null || isStr(v, max)
const isRedacted = (v) => v === null || v === '' || redactSecretTokens(v) === v
const isSafeSegName = (n) => typeof n === 'string' && n.length > 0 && n.length <= 128 && !n.includes('/') && !n.includes('\\') && !n.includes('..') && !n.startsWith('.')
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const segFileName = (seg) => (seg?.compressed && !String(seg.file || '').endsWith('.gz') ? `${seg.file}.gz` : String(seg?.file || ''))

const emptyResult = (sidecarPath, opts = {}) => ({
  ok: Boolean(opts.ok), sidecarPath, sourceMode: opts.sourceMode || 'legacy',
  rebuilt: Boolean(opts.rebuilt), incremental: Boolean(opts.incremental), cacheHit: Boolean(opts.cacheHit),
  bytesRead: opts.bytesRead || 0, skippedOversizedLines: opts.skippedOversizedLines || 0,
  persisted: Boolean(opts.persisted), rebuiltFromCorrupt: Boolean(opts.rebuiltFromCorrupt), sidecar: opts.sidecar || null
})

export function sanitizeIndexedText(raw, maxLen = 240) {
  const str = String(raw || '').trim()
  if (!str) return ''
  const compact = redactSecretTokens(str.length > 4096 ? str.slice(0, 4096) : str).replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  return compact.length > maxLen ? `${compact.slice(0, Math.max(1, maxLen - 1))}…` : compact
}

export function isValidCachedEventRecord(rec, expectedThreadId) {
  if (!isPlain(rec)) return false
  const keys = Object.keys(rec)
  if (keys.length === 0 || keys.some((k) => !ALLOWED_EVENT_FIELD_SET.has(k))) return false
  return (
    isNonNeg(rec.seq) && isNonNeg(rec.ts) &&
    typeof rec.threadId === 'string' && rec.threadId === expectedThreadId &&
    isNullStr(rec.turnId, 128) && isRedacted(rec.turnId) &&
    typeof rec.type === 'string' && rec.type.trim().length > 0 && rec.type.length <= 120 && isRedacted(rec.type) &&
    isNullStr(rec.worktreePath, 1024) && isRedacted(rec.worktreePath) &&
    isStr(rec.worktreeName, 120) && isRedacted(rec.worktreeName) &&
    isStr(rec.agentId, 80) && isRedacted(rec.agentId) &&
    isStr(rec.vendor, 80) && isRedacted(rec.vendor) &&
    isStr(rec.pillKey, 120) && isRedacted(rec.pillKey) &&
    isStr(rec.title, 160) && isRedacted(rec.title) &&
    isStr(rec.status, 60) && isRedacted(rec.status) &&
    isStr(rec.errorPreview, 240) && isRedacted(rec.errorPreview) &&
    (rec.elapsedMs === null || isNonNeg(rec.elapsedMs))
  )
}

export function compactIndexedEventRecord(raw, fallbackThreadId, fallbackSeq) {
  if (!raw || typeof raw !== 'object' || !raw.type) return null
  const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : {}
  const type = sanitizeIndexedText(raw.type, 120)
  const threadId = String(fallbackThreadId || raw.threadId || '').trim().slice(0, 128)
  if (!type || !threadId) return null

  const seqNum = Number(raw.seq)
  const tsNum = Number(raw.ts)
  const elapsedNum = Number(p.elapsedMs)
  const rawWtPath = normalizeFsPath(raw.worktreePath || p.worktreePath || '').replace(/\\/g, '/')
  const worktreePath = rawWtPath ? redactSecretTokens(rawWtPath).slice(0, 1024) : null

  return {
    seq: Number.isFinite(seqNum) && seqNum >= 0 ? Math.floor(seqNum) : Math.max(0, Math.floor(fallbackSeq || 0)),
    ts: Number.isFinite(tsNum) && tsNum >= 0 ? tsNum : 0,
    threadId,
    turnId: raw.turnId ? sanitizeIndexedText(raw.turnId, 128) || null : null,
    type,
    worktreePath,
    worktreeName: sanitizeIndexedText(String(raw.worktreeName || p.worktreeName || '').trim() || (worktreePath ? path.basename(worktreePath) : ''), 120),
    agentId: sanitizeIndexedText(p.agentId || p.fromAgentId || p.brainId || '', 80),
    vendor: sanitizeIndexedText(p.vendor || p.nextVendor || p.modelProvider || '', 80),
    pillKey: sanitizeIndexedText(p.pillKey || p.jobId || '', 120),
    title: sanitizeIndexedText(p.title || p.skillName || p.question || p.userText || p.command || '', 160),
    status: sanitizeIndexedText(p.status || p.verdict || p.reviewVerdict || '', 60),
    errorPreview: sanitizeIndexedText(p.error || p.reason || p.emptyReason || p.failoverNote || '', 240),
    elapsedMs: Number.isFinite(elapsedNum) && elapsedNum >= 0 ? Math.round(elapsedNum) : null
  }
}

function isValidSidecarObject(obj, expectedThreadId = null) {
  if (!isPlain(obj) || Object.keys(obj).some((k) => !ALLOWED_SIDECAR_FIELDS.has(k))) return false
  if (obj.version !== SIDECAR_INDEX_VERSION || typeof obj.threadId !== 'string' || !obj.threadId || obj.threadId.length > 128) return false
  if (expectedThreadId && obj.threadId !== expectedThreadId) return false
  if ((obj.sourceMode !== 'legacy' && obj.sourceMode !== 'segmented') || !isNullStr(obj.lastIndexedSeg, 128)) return false
  if (!isNonNeg(obj.lastIndexedOffset) || !isNonNeg(obj.fileSize) || (obj.sourceMode === 'legacy' && obj.lastIndexedOffset > obj.fileSize)) return false
  if (typeof obj.headHash !== 'string' || (obj.headHash !== '' && !/^[0-9a-f]{64}$/.test(obj.headHash))) return false
  if (!Number.isInteger(obj.totalEvents) || obj.totalEvents < 0 || !isNonNeg(obj.lastErrorAt) || !isNonNeg(obj.updatedAt)) return false
  if (!isNonNeg(obj.maxEntriesPerThread) || obj.maxEntriesPerThread < 1 || !isNonNeg(obj.maxLineBytes) || obj.maxLineBytes < 256 || !isNonNeg(obj.sparseStride) || obj.sparseStride < 1) return false
  if (!isPlain(obj.typeCounts) || Object.entries(obj.typeCounts).some(([k, v]) => !k || k.length > 120 || !isRedacted(k) || !Number.isInteger(v) || v < 0)) return false
  if (!Array.isArray(obj.sparseOffsets) || obj.sparseOffsets.length > MAX_SPARSE_OFFSETS) return false
  const maxOff = obj.sourceMode === 'legacy' ? obj.lastIndexedOffset : 0
  for (const sp of obj.sparseOffsets) {
    if (!isPlain(sp) || Object.keys(sp).some((k) => !ALLOWED_SPARSE_FIELDS.has(k)) || !isNonNeg(sp.seq) || !isNonNeg(sp.ts) || !isNonNeg(sp.byteOffset) || !isNonNeg(sp.lineLen) || (maxOff > 0 && sp.byteOffset >= maxOff) || typeof sp.type !== 'string' || !sp.type || sp.type.length > 120 || !isRedacted(sp.type)) return false
  }
  return Array.isArray(obj.recentEvents) && obj.recentEvents.length <= obj.maxEntriesPerThread && obj.recentEvents.every((rec) => isValidCachedEventRecord(rec, obj.threadId))
}

const parseSidecarRaw = (raw, expectedThreadId = null) => {
  try {
    const parsed = JSON.parse(raw)
    return isValidSidecarObject(parsed, expectedThreadId)
      ? { valid: true, corrupt: false, sidecar: parsed, symlink: false }
      : { valid: false, corrupt: true, sidecar: null, symlink: false }
  } catch { return { valid: false, corrupt: true, sidecar: null, symlink: false } }
}
const parseManifestDuckType = (raw) => {
  try { const m = JSON.parse(raw); return m && typeof m === 'object' && m.version === 1 && Array.isArray(m.segments) ? m : null } catch { return null }
}
const finalizeLegacyEmpty = (sidecarPath, threadId, opts, prev) => emptyResult(sidecarPath, {
  ok: true, rebuiltFromCorrupt: prev.corrupt,
  sidecar: buildSidecar(createAccumulator(threadId, opts), { threadId, sourceMode: 'legacy', lastIndexedSeg: null, lastIndexedOffset: 0, fileSize: 0, headHash: '', opts })
})
const decideIncremental = (existing, fileSize, opts, getPrefixHash) => {
  if (!canReuseBase(existing, 'legacy', opts) || fileSize < existing.lastIndexedOffset) return { action: 'rebuild', startOff: 0 }
  if (existing.lastIndexedOffset === 0 && existing.fileSize === 0 && fileSize === 0) return { action: 'hit', startOff: 0 }
  if (existing.lastIndexedOffset > 0 && getPrefixHash(Math.min(existing.lastIndexedOffset, HEAD_HASH_BYTES)) === existing.headHash) {
    return fileSize === existing.lastIndexedOffset ? { action: 'hit', startOff: 0 } : { action: 'inc', startOff: existing.lastIndexedOffset }
  }
  return { action: 'rebuild', startOff: 0 }
}

export function getThreadSidecarIndexPath(threadDir) {
  return path.join(path.resolve(String(threadDir || '')), EVENTS_SUBDIR, SIDECAR_INDEX_FILENAME)
}

export function loadThreadSidecarIndex(threadDir, { expectedThreadId = null } = {}) {
  if (!threadDir || typeof threadDir !== 'string') return null
  const sidecarPath = getThreadSidecarIndexPath(threadDir)
  try {
    const dSt = fs.lstatSync(path.dirname(sidecarPath))
    if (!dSt.isDirectory() || dSt.isSymbolicLink()) return null
    const fSt = fs.lstatSync(sidecarPath)
    if (!fSt.isFile() || fSt.isSymbolicLink()) return null
    const parsed = parseSidecarRaw(fs.readFileSync(sidecarPath, 'utf8'), expectedThreadId)
    return parsed.valid ? parsed.sidecar : null
  } catch {
    return null
  }
}

function loadSidecarStatusSync(sidecarPath, expectedThreadId) {
  try {
    const dSt = fs.lstatSync(path.dirname(sidecarPath))
    if (dSt.isSymbolicLink()) return { valid: false, corrupt: true, sidecar: null, symlink: true }
    if (!dSt.isDirectory()) return { valid: false, corrupt: false, sidecar: null, symlink: false }
  } catch {
    return { valid: false, corrupt: false, sidecar: null, symlink: false }
  }
  try {
    const st = fs.lstatSync(sidecarPath)
    if (!st.isFile() || st.isSymbolicLink()) return { valid: false, corrupt: st.isSymbolicLink(), sidecar: null, symlink: st.isSymbolicLink() }
    return parseSidecarRaw(fs.readFileSync(sidecarPath, 'utf8'), expectedThreadId)
  } catch (err) {
    return { valid: false, corrupt: err?.code !== 'ENOENT', sidecar: null, symlink: false }
  }
}

async function loadSidecarStatusAsync(sidecarPath, expectedThreadId) {
  try {
    const dSt = await fsp.lstat(path.dirname(sidecarPath))
    if (dSt.isSymbolicLink()) return { valid: false, corrupt: true, sidecar: null, symlink: true }
    if (!dSt.isDirectory()) return { valid: false, corrupt: false, sidecar: null, symlink: false }
  } catch {
    return { valid: false, corrupt: false, sidecar: null, symlink: false }
  }
  try {
    const st = await fsp.lstat(sidecarPath)
    if (!st.isFile() || st.isSymbolicLink()) return { valid: false, corrupt: st.isSymbolicLink(), sidecar: null, symlink: st.isSymbolicLink() }
    return parseSidecarRaw(await fsp.readFile(sidecarPath, 'utf8'), expectedThreadId)
  } catch (err) {
    return { valid: false, corrupt: err?.code !== 'ENOENT', sidecar: null, symlink: false }
  }
}

export async function writeFileAtomicPrivateAsync(filePath, content) {
  const dir = path.dirname(filePath)
  const checkNoLink = async (p) => {
    try {
      if ((await fsp.lstat(p)).isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${p}`)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
  await checkNoLink(filePath)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  await checkNoLink(dir)
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  let fh = null
  try {
    fh = await fsp.open(tmpPath, 'wx', 0o600)
    await fh.writeFile(content, 'utf8')
    try { await fh.chmod(0o600) } catch { /* ignore */ }
    await fh.close()
    fh = null
    await checkNoLink(filePath)
    await fsp.rename(tmpPath, filePath)
  } catch (err) {
    if (fh !== null) { try { await fh.close() } catch { /* ignore */ } }
    try { await fsp.unlink(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

function resolveOptions(opts = {}) {
  return {
    threadId: typeof opts.threadId === 'string' && opts.threadId.trim() ? opts.threadId.trim().slice(0, 128) : '',
    maxEntriesPerThread: clampInt(opts.maxEntriesPerThread, 1, 5000, DEFAULT_MAX_RECENT_EVENTS),
    maxLineBytes: clampInt(opts.maxLineBytes, 256, 1024 * 1024, DEFAULT_SIDECAR_MAX_LINE_BYTES),
    sparseStride: clampInt(opts.sparseStride, 1, 1024, DEFAULT_SIDECAR_SPARSE_STRIDE),
    chunkBytes: clampInt(opts.chunkBytes, 1024, 4 * 1024 * 1024, DEFAULT_CHUNK_BYTES),
    persist: opts.persist !== false,
    forceRebuild: opts.forceRebuild === true
  }
}

function canReuseBase(existing, sourceMode, opts) {
  return Boolean(
    existing && !opts.forceRebuild &&
    existing.sourceMode === sourceMode &&
    existing.maxEntriesPerThread === opts.maxEntriesPerThread &&
    existing.maxLineBytes === opts.maxLineBytes &&
    existing.sparseStride === opts.sparseStride
  )
}

function createAccumulator(threadId, opts, base = null) {
  return {
    threadId, maxEntries: opts.maxEntriesPerThread, lineBudget: opts.maxLineBytes, sparseStride: opts.sparseStride,
    totalEvents: base ? base.totalEvents : 0, typeCounts: base ? { ...base.typeCounts } : {},
    lastErrorAt: base ? base.lastErrorAt : 0, sparseOffsets: base ? base.sparseOffsets.slice() : [],
    recentEvents: base ? base.recentEvents.slice() : [], skippedOversizedLines: 0, lastEventSparse: null
  }
}

function compactSparse(arr) {
  if (arr.length <= MAX_SPARSE_OFFSETS) return arr
  const out = []
  for (let i = 0; i < arr.length; i += 2) out.push(arr[i])
  const last = arr[arr.length - 1]
  if (out[out.length - 1]?.byteOffset !== last.byteOffset || out[out.length - 1]?.seq !== last.seq) {
    if (out.length >= MAX_SPARSE_OFFSETS) out[out.length - 1] = last
    else out.push(last)
  }
  return out
}

function ingestLine(acc, rawBuf, byteOffset, lineLen) {
  let end = rawBuf.length
  if (end > 0 && rawBuf[end - 1] === 0x0d) end -= 1
  if (end <= 0) return
  const trimmed = (end === rawBuf.length ? rawBuf : rawBuf.subarray(0, end)).toString('utf8').trim()
  if (!trimmed) return
  let parsed = null
  try { parsed = JSON.parse(trimmed) } catch { return }
  const ev = compactIndexedEventRecord(parsed, acc.threadId, acc.totalEvents + 1)
  if (!ev) return

  acc.totalEvents += 1
  acc.typeCounts[ev.type] = (acc.typeCounts[ev.type] || 0) + 1
  const t = ev.type.toLowerCase()
  if ((t === 'step.failed' || t === 'job.stalled' || t.endsWith('.error') || ev.errorPreview) && ev.ts > acc.lastErrorAt) {
    acc.lastErrorAt = ev.ts
  }
  acc.recentEvents.push(ev)
  if (acc.recentEvents.length > acc.maxEntries * 2) acc.recentEvents = acc.recentEvents.slice(-acc.maxEntries)

  const sp = { seq: ev.seq, ts: ev.ts, byteOffset, lineLen, type: ev.type }
  acc.lastEventSparse = sp
  if (acc.totalEvents === 1 || (acc.totalEvents - 1) % acc.sparseStride === 0) {
    acc.sparseOffsets.push(sp)
    if (acc.sparseOffsets.length > MAX_SPARSE_OFFSETS) acc.sparseOffsets = compactSparse(acc.sparseOffsets)
  }
}

function createLineScanner(startOffset, acc) {
  let carry = Buffer.alloc(0)
  let carryOversized = false
  let lineStart = startOffset
  let committed = startOffset
  return {
    feed(slice, chunkOff) {
      let pos = 0
      while (pos < slice.length) {
        const nl = slice.indexOf(0x0a, pos)
        if (nl === -1) break
        const seg = slice.subarray(pos, nl)
        const lineEnd = chunkOff + nl
        if (carryOversized || carry.length + seg.length > acc.lineBudget) {
          acc.skippedOversizedLines += 1
        } else {
          ingestLine(acc, carry.length === 0 ? seg : Buffer.concat([carry, seg]), lineStart, lineEnd + 1 - lineStart)
        }
        committed = lineEnd + 1
        lineStart = committed
        carry = Buffer.alloc(0)
        carryOversized = false
        pos = nl + 1
      }
      if (pos < slice.length && !carryOversized) {
        const rem = slice.subarray(pos)
        if (carry.length + rem.length > acc.lineBudget) {
          carryOversized = true
          carry = Buffer.alloc(0)
        } else {
          carry = carry.length === 0 ? Buffer.from(rem) : Buffer.concat([carry, rem])
        }
      }
    },
    getCommittedOffset: () => committed
  }
}

function buildSidecar(acc, { threadId, sourceMode, lastIndexedSeg, lastIndexedOffset, fileSize, headHash, opts }) {
  if (acc.recentEvents.length > acc.maxEntries) acc.recentEvents = acc.recentEvents.slice(-acc.maxEntries)
  if (acc.lastEventSparse) {
    const tail = acc.sparseOffsets[acc.sparseOffsets.length - 1]
    if (!tail || tail.byteOffset !== acc.lastEventSparse.byteOffset || tail.seq !== acc.lastEventSparse.seq) {
      acc.sparseOffsets.push(acc.lastEventSparse)
      if (acc.sparseOffsets.length > MAX_SPARSE_OFFSETS) acc.sparseOffsets = compactSparse(acc.sparseOffsets)
    }
  }
  return {
    version: SIDECAR_INDEX_VERSION, threadId, sourceMode, lastIndexedSeg: lastIndexedSeg ?? null,
    lastIndexedOffset, fileSize, headHash, totalEvents: acc.totalEvents, typeCounts: acc.typeCounts,
    lastErrorAt: acc.lastErrorAt, maxEntriesPerThread: opts.maxEntriesPerThread, maxLineBytes: opts.maxLineBytes,
    sparseStride: opts.sparseStride, sparseOffsets: acc.sparseOffsets, recentEvents: acc.recentEvents, updatedAt: Date.now()
  }
}

function readHeadSync(fd, len) {
  if (len <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(len)
  let total = 0
  while (total < len) {
    const n = fs.readSync(fd, buf, total, len - total, total)
    if (n <= 0) break
    total += n
  }
  return total === buf.length ? buf : buf.subarray(0, total)
}

async function readHeadAsync(fh, len) {
  if (len <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(len)
  let total = 0
  while (total < len) {
    const r = await fh.read(buf, total, len - total, total)
    if (!r || r.bytesRead <= 0) break
    total += r.bytesRead
  }
  return total === buf.length ? buf : buf.subarray(0, total)
}

function scanFdSync(fd, startOff, endOff, chunkBytes, scanner) {
  const remaining = endOff - startOff
  if (remaining <= 0) return 0
  const buf = Buffer.allocUnsafe(Math.min(chunkBytes, remaining))
  let off = startOff
  let readTotal = 0
  while (off < endOff) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, endOff - off), off)
    if (n <= 0) break
    readTotal += n
    scanner.feed(buf.subarray(0, n), off)
    off += n
  }
  return readTotal
}

async function scanFhAsync(fh, startOff, endOff, chunkBytes, scanner) {
  const remaining = endOff - startOff
  if (remaining <= 0) return 0
  const buf = Buffer.allocUnsafe(Math.min(chunkBytes, remaining))
  let off = startOff
  let readTotal = 0
  while (off < endOff) {
    const r = await fh.read(buf, 0, Math.min(buf.length, endOff - off), off)
    const n = r?.bytesRead || 0
    if (n <= 0) break
    readTotal += n
    scanner.feed(buf.subarray(0, n), off)
    off += n
  }
  return readTotal
}

function persistSync(sidecarPath, sidecar, allow) {
  if (!allow) return false
  try {
    writeFileAtomicPrivate(sidecarPath, `${JSON.stringify(sidecar)}\n`, { dirMode: 0o700, rejectSymlink: true })
    return true
  } catch {
    return false
  }
}

async function persistAsync(sidecarPath, sidecar, allow) {
  if (!allow) return false
  try {
    await writeFileAtomicPrivateAsync(sidecarPath, `${JSON.stringify(sidecar)}\n`)
    return true
  } catch {
    return false
  }
}

export function refreshThreadSidecarIndex(threadDir, options = {}) {
  const resolvedDir = path.resolve(String(threadDir || ''))
  const opts = resolveOptions(options)
  const threadId = opts.threadId || path.basename(resolvedDir)
  const sidecarPath = getThreadSidecarIndexPath(resolvedDir)
  const prev = loadSidecarStatusSync(sidecarPath, threadId)
  const existing = prev.valid ? prev.sidecar : null
  try { const st = fs.lstatSync(resolvedDir); if (!st.isDirectory() || st.isSymbolicLink()) return emptyResult(sidecarPath) } catch { return emptyResult(sidecarPath) }

  const manifestPath = path.join(resolvedDir, EVENTS_SUBDIR, MANIFEST_FILENAME)
  let manifest = null
  if (!prev.symlink) {
    try { const mSt = fs.lstatSync(manifestPath); if (mSt.isFile() && !mSt.isSymbolicLink()) manifest = parseManifestDuckType(fs.readFileSync(manifestPath, 'utf8')) } catch { manifest = null }
  }
  if (manifest) {
    const acc = createAccumulator(threadId, opts)
    const segs = manifest.segments
    let bytesRead = 0; let lastOff = 0; let lastSize = 0; let lastHash = ''
    for (let i = 0; i < segs.length; i += 1) {
      const fn = segFileName(segs[i])
      if (!isSafeSegName(fn)) continue
      const sp = path.join(path.dirname(manifestPath), fn)
      let st = null; try { st = fs.lstatSync(sp) } catch { continue }
      if (!st.isFile() || st.isSymbolicLink()) continue
      const isLast = i === segs.length - 1
      if (fn.endsWith('.gz')) {
        const gz = fs.readFileSync(sp); bytesRead += gz.length
        const raw = zlib.gunzipSync(gz); const sc = createLineScanner(0, acc); sc.feed(raw, 0)
        if (isLast) { lastOff = sc.getCommittedOffset(); lastSize = raw.length; lastHash = raw.length ? sha256Hex(raw.subarray(0, Math.min(raw.length, HEAD_HASH_BYTES))) : '' }
      } else {
        const fd = fs.openSync(sp, 'r')
        try {
          const sz = Number(fs.fstatSync(fd).size) || 0; const sc = createLineScanner(0, acc)
          bytesRead += scanFdSync(fd, 0, sz, opts.chunkBytes, sc)
          if (isLast) { lastOff = sc.getCommittedOffset(); lastSize = sz; const hl = Math.min(lastOff, HEAD_HASH_BYTES); lastHash = hl ? sha256Hex(readHeadSync(fd, hl)) : '' }
        } finally { try { fs.closeSync(fd) } catch { /* ignore */ } }
      }
    }
    const lastSeg = segs.length ? String(segs[segs.length - 1].id ?? segs[segs.length - 1].file ?? '') : null
    const sidecar = buildSidecar(acc, { threadId, sourceMode: 'segmented', lastIndexedSeg: lastSeg, lastIndexedOffset: lastOff, fileSize: lastSize, headHash: lastHash, opts })
    return emptyResult(sidecarPath, { ok: true, sourceMode: 'segmented', rebuilt: true, bytesRead, skippedOversizedLines: acc.skippedOversizedLines, persisted: !prev.symlink && persistSync(sidecarPath, sidecar, opts.persist), rebuiltFromCorrupt: prev.corrupt, sidecar })
  }

  const eventsPath = path.join(resolvedDir, 'events.jsonl')
  let evSt = null; try { evSt = fs.lstatSync(eventsPath) } catch { return finalizeLegacyEmpty(sidecarPath, threadId, opts, prev) }
  if (!evSt.isFile() || evSt.isSymbolicLink()) return emptyResult(sidecarPath)

  const fd = fs.openSync(eventsPath, 'r')
  try {
    const fileSize = Number(fs.fstatSync(fd).size) || 0
    const d = decideIncremental(existing, fileSize, opts, (n) => sha256Hex(readHeadSync(fd, n)))
    if (d.action === 'hit') return emptyResult(sidecarPath, { ok: true, cacheHit: true, sidecar: existing })
    const inc = d.action === 'inc'
    const acc = createAccumulator(threadId, opts, inc ? existing : null)
    const sc = createLineScanner(d.startOff, acc)
    const bytesRead = scanFdSync(fd, d.startOff, fileSize, opts.chunkBytes, sc)
    const committed = sc.getCommittedOffset()
    const hl = Math.min(committed, HEAD_HASH_BYTES)
    const sidecar = buildSidecar(acc, { threadId, sourceMode: 'legacy', lastIndexedSeg: null, lastIndexedOffset: committed, fileSize, headHash: hl > 0 ? sha256Hex(readHeadSync(fd, hl)) : '', opts })
    return emptyResult(sidecarPath, { ok: true, rebuilt: !inc, incremental: inc, bytesRead, skippedOversizedLines: acc.skippedOversizedLines, persisted: !prev.symlink && persistSync(sidecarPath, sidecar, opts.persist), rebuiltFromCorrupt: prev.corrupt, sidecar })
  } finally { try { fs.closeSync(fd) } catch { /* ignore */ } }
}

export async function refreshThreadSidecarIndexAsync(threadDir, options = {}) {
  const resolvedDir = path.resolve(String(threadDir || ''))
  const opts = resolveOptions(options)
  const threadId = opts.threadId || path.basename(resolvedDir)
  const sidecarPath = getThreadSidecarIndexPath(resolvedDir)
  const prev = await loadSidecarStatusAsync(sidecarPath, threadId)
  const existing = prev.valid ? prev.sidecar : null
  try { const st = await fsp.lstat(resolvedDir); if (!st.isDirectory() || st.isSymbolicLink()) return emptyResult(sidecarPath) } catch { return emptyResult(sidecarPath) }

  const manifestPath = path.join(resolvedDir, EVENTS_SUBDIR, MANIFEST_FILENAME)
  let manifest = null
  if (!prev.symlink) {
    try { const mSt = await fsp.lstat(manifestPath); if (mSt.isFile() && !mSt.isSymbolicLink()) manifest = parseManifestDuckType(await fsp.readFile(manifestPath, 'utf8')) } catch { manifest = null }
  }
  if (manifest) {
    const acc = createAccumulator(threadId, opts)
    const segs = manifest.segments
    let bytesRead = 0; let lastOff = 0; let lastSize = 0; let lastHash = ''
    for (let i = 0; i < segs.length; i += 1) {
      const fn = segFileName(segs[i])
      if (!isSafeSegName(fn)) continue
      const sp = path.join(path.dirname(manifestPath), fn)
      let st = null; try { st = await fsp.lstat(sp) } catch { continue }
      if (!st.isFile() || st.isSymbolicLink()) continue
      const isLast = i === segs.length - 1
      if (fn.endsWith('.gz')) {
        const gz = await fsp.readFile(sp); bytesRead += gz.length
        const raw = await gunzipAsync(gz); const sc = createLineScanner(0, acc); sc.feed(raw, 0)
        if (isLast) { lastOff = sc.getCommittedOffset(); lastSize = raw.length; lastHash = raw.length ? sha256Hex(raw.subarray(0, Math.min(raw.length, HEAD_HASH_BYTES))) : '' }
      } else {
        const fh = await fsp.open(sp, 'r')
        try {
          const sz = Number((await fh.stat()).size) || 0; const sc = createLineScanner(0, acc)
          bytesRead += await scanFhAsync(fh, 0, sz, opts.chunkBytes, sc)
          if (isLast) { lastOff = sc.getCommittedOffset(); lastSize = sz; const hl = Math.min(lastOff, HEAD_HASH_BYTES); lastHash = hl ? sha256Hex(await readHeadAsync(fh, hl)) : '' }
        } finally { try { await fh.close() } catch { /* ignore */ } }
      }
    }
    const lastSeg = segs.length ? String(segs[segs.length - 1].id ?? segs[segs.length - 1].file ?? '') : null
    const sidecar = buildSidecar(acc, { threadId, sourceMode: 'segmented', lastIndexedSeg: lastSeg, lastIndexedOffset: lastOff, fileSize: lastSize, headHash: lastHash, opts })
    return emptyResult(sidecarPath, { ok: true, sourceMode: 'segmented', rebuilt: true, bytesRead, skippedOversizedLines: acc.skippedOversizedLines, persisted: !prev.symlink && (await persistAsync(sidecarPath, sidecar, opts.persist)), rebuiltFromCorrupt: prev.corrupt, sidecar })
  }

  const eventsPath = path.join(resolvedDir, 'events.jsonl')
  let evSt = null; try { evSt = await fsp.lstat(eventsPath) } catch { return finalizeLegacyEmpty(sidecarPath, threadId, opts, prev) }
  if (!evSt.isFile() || evSt.isSymbolicLink()) return emptyResult(sidecarPath)

  const fh = await fsp.open(eventsPath, 'r')
  try {
    const fileSize = Number((await fh.stat()).size) || 0
    let action = 'rebuild'; let startOff = 0
    if (canReuseBase(existing, 'legacy', opts) && fileSize >= existing.lastIndexedOffset) {
      if (existing.lastIndexedOffset === 0 && existing.fileSize === 0 && fileSize === 0) action = 'hit'
      else if (existing.lastIndexedOffset > 0 && sha256Hex(await readHeadAsync(fh, Math.min(existing.lastIndexedOffset, HEAD_HASH_BYTES))) === existing.headHash) {
        if (fileSize === existing.lastIndexedOffset) action = 'hit'
        else { action = 'inc'; startOff = existing.lastIndexedOffset }
      }
    }
    if (action === 'hit') return emptyResult(sidecarPath, { ok: true, cacheHit: true, sidecar: existing })
    const inc = action === 'inc'
    const acc = createAccumulator(threadId, opts, inc ? existing : null)
    const sc = createLineScanner(startOff, acc)
    const bytesRead = await scanFhAsync(fh, startOff, fileSize, opts.chunkBytes, sc)
    const committed = sc.getCommittedOffset()
    const hl = Math.min(committed, HEAD_HASH_BYTES)
    const sidecar = buildSidecar(acc, { threadId, sourceMode: 'legacy', lastIndexedSeg: null, lastIndexedOffset: committed, fileSize, headHash: hl > 0 ? sha256Hex(await readHeadAsync(fh, hl)) : '', opts })
    return emptyResult(sidecarPath, { ok: true, rebuilt: !inc, incremental: inc, bytesRead, skippedOversizedLines: acc.skippedOversizedLines, persisted: !prev.symlink && (await persistAsync(sidecarPath, sidecar, opts.persist)), rebuiltFromCorrupt: prev.corrupt, sidecar })
  } finally { try { await fh.close() } catch { /* ignore */ } }
}

/**
 * Binary-search `sparseOffsets` for the floor offset matching `target.seq` or `target.ts`.
 * Falls back to a linear floor scan if entries are not monotonically ordered.
 */
export function lookupThreadSparseOffset(threadDirOrSidecar, target = {}) {
  const sidecar = typeof threadDirOrSidecar === 'string'
    ? loadThreadSidecarIndex(threadDirOrSidecar)
    : isPlain(threadDirOrSidecar) ? threadDirOrSidecar : null
  const offsets = Array.isArray(sidecar?.sparseOffsets) ? sidecar.sparseOffsets : []
  if (offsets.length === 0) return null

  const hasSeq = target?.seq !== undefined && target?.seq !== null && Number.isFinite(Number(target.seq))
  const hasTs = !hasSeq && target?.ts !== undefined && target?.ts !== null && Number.isFinite(Number(target.ts))
  if (!hasSeq && !hasTs) return null

  const field = hasSeq ? 'seq' : 'ts'
  const needle = Number(hasSeq ? target.seq : target.ts)
  let monotonic = true
  for (let i = 1; i < offsets.length; i += 1) {
    if (Number(offsets[i][field]) < Number(offsets[i - 1][field])) { monotonic = false; break }
  }
  if (monotonic) {
    if (needle < Number(offsets[0][field])) return offsets[0]
    let lo = 0; let hi = offsets.length - 1; let best = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (Number(offsets[mid][field]) <= needle) { best = mid; lo = mid + 1 } else { hi = mid - 1 }
    }
    return offsets[best]
  }
  let best = null
  for (const entry of offsets) {
    const val = Number(entry[field])
    if (val <= needle && (!best || val >= Number(best[field]))) best = entry
  }
  return best || offsets[0]
}
