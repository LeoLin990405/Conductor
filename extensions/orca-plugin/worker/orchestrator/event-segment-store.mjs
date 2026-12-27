/**
 * orchestrator/event-segment-store.mjs — 3FS Immutable Segment Store (v17.3)
 *
 * Pure Node.js 20+ ESM, zero runtime npm deps, zero sibling imports.
 * Append-only 0o600 segments (`seg-000001.jsonl`), SHA-256 sealing + sparse
 * byte-offset index (`sparse-000001.json`), verified `.gz` cold tiering,
 * manifest pruning + binary-search range reads, non-destructive legacy
 * migration, and forensic corrupt-manifest recovery.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const SEGMENT_MANIFEST_VERSION = 1
export const DEFAULT_MAX_SEGMENT_BYTES = 524288 // 512 KiB
export const DEFAULT_SPARSE_STRIDE = 32
export const EVENTS_SUBDIR = 'events'
export const MANIFEST_FILENAME = 'manifest.json'

const SEG_FILE_RE = /^seg-(\d{6})\.jsonl(\.gz)?$/
const SPARSE_FILE_RE = /^sparse-(\d{6})\.json$/
const DEFAULT_COLD_ARCHIVE_AGE_MS = 30 * 24 * 60 * 60 * 1000
const LEGACY_CHUNK_BYTES = 64 * 1024
const OPEN_NOFOLLOW = fs.constants.O_NOFOLLOW || 0
const SHA256_RE = /^[0-9a-f]{64}$/

const makeError = (code, message, cause) =>
  Object.assign(new Error(message), { code, ...(cause !== undefined ? { cause } : {}) })

function rejectSymlink(targetPath) {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      throw makeError('ERR_SYMLINK', `Refusing to access symbolic link: ${targetPath}`)
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return
    throw err
  }
}

function rejectSymlinksOnEventsDir(threadDir) {
  rejectSymlink(threadDir)
  rejectSymlink(getThreadEventsDir(threadDir))
}

function chmod0600(filePath) {
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600)
}

function writeAllSync(fd, buf) {
  let written = 0
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written)
  }
}

function ensureEventsDir(threadDir) {
  const eventsDir = getThreadEventsDir(threadDir)
  rejectSymlink(threadDir)
  rejectSymlink(eventsDir)
  fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 })
  rejectSymlink(eventsDir)
  return eventsDir
}

function writeAtomic0600(targetPath, content) {
  const dir = path.dirname(targetPath)
  rejectSymlink(targetPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  rejectSymlink(dir)
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  let fd = null
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | OPEN_NOFOLLOW
    fd = fs.openSync(tmp, flags, 0o600)
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    writeAllSync(fd, buf)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    chmod0600(tmp)
    rejectSymlink(targetPath)
    fs.renameSync(tmp, targetPath)
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

function formatSegNum(id) {
  const n = Number(id)
  if (!Number.isInteger(n) || n < 1 || n > 999999) {
    throw makeError('ERR_INVALID_SEG_ID', `Invalid segment id: ${id}`)
  }
  return String(n).padStart(6, '0')
}

function parseSegId(segId) {
  if (typeof segId === 'number') return formatSegNum(segId) && segId
  const match = String(segId ?? '').trim().match(/^(?:seg-)?(\d+)(?:\.jsonl(?:\.gz)?)?$/)
  if (!match) throw makeError('ERR_INVALID_SEG_ID', `Invalid segment id: ${segId}`)
  const n = Number.parseInt(match[1], 10)
  formatSegNum(n)
  return n
}

const segFilename = (id, compressed = false) => `seg-${formatSegNum(id)}.jsonl${compressed ? '.gz' : ''}`
const sparseFilename = (id) => `sparse-${formatSegNum(id)}.json`

function assertSafeSegFilename(file) {
  if (typeof file !== 'string' || !SEG_FILE_RE.test(file) || path.basename(file) !== file) {
    throw makeError('ERR_CORRUPT_MANIFEST', `Unsafe segment filename in manifest: ${String(file)}`)
  }
}

function extractRecordSeq(record) {
  const raw = record?.seq
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function extractRecordTs(record) {
  for (const raw of [record?.ts, record?.timestamp, record?.createdAt]) {
    if (raw === null || raw === undefined || raw === '') continue
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    if (typeof raw === 'string') {
      const asNum = Number(raw)
      if (Number.isFinite(asNum)) return asNum
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

const extractRecordType = (record) =>
  typeof record?.type === 'string' && record.type.length > 0 ? record.type : 'unknown'

const createEmptySegmentMeta = (id) => ({
  id, file: segFilename(id, false), seqStart: null, seqEnd: null, tsMin: null, tsMax: null,
  byteSize: 0, eventCount: 0, sha256: null, sealed: false, compressed: false, typeCounts: {}
})

function updateSegmentMeta(meta, { seq, ts, type, lineLen }) {
  meta.byteSize += lineLen
  meta.eventCount += 1
  if (seq !== null) {
    if (meta.seqStart === null || seq < meta.seqStart) meta.seqStart = seq
    if (meta.seqEnd === null || seq > meta.seqEnd) meta.seqEnd = seq
  }
  if (ts !== null) {
    if (meta.tsMin === null || ts < meta.tsMin) meta.tsMin = ts
    if (meta.tsMax === null || ts > meta.tsMax) meta.tsMax = ts
  }
  meta.typeCounts[type] = (meta.typeCounts[type] || 0) + 1
}

function validateSegmentEntry(seg, idx) {
  if (!seg || typeof seg !== 'object' || Array.isArray(seg)) throw makeError('ERR_CORRUPT_MANIFEST', `Invalid segment entry at index ${idx}`)
  if (!Number.isInteger(seg.id) || seg.id < 1) throw makeError('ERR_CORRUPT_MANIFEST', `Invalid segment id at index ${idx}: ${String(seg.id)}`)
  assertSafeSegFilename(seg.file)
  if (Boolean(seg.compressed) !== seg.file.endsWith('.gz')) throw makeError('ERR_CORRUPT_MANIFEST', `Segment ${seg.id} compressed flag mismatches filename ${seg.file}`)
  if (typeof seg.sealed !== 'boolean') throw makeError('ERR_CORRUPT_MANIFEST', `Segment ${seg.id} missing boolean sealed flag`)
  if (!Number.isInteger(seg.byteSize) || seg.byteSize < 0 || !Number.isInteger(seg.eventCount) || seg.eventCount < 0) throw makeError('ERR_CORRUPT_MANIFEST', `Segment ${seg.id} has invalid byteSize/eventCount`)
  if (seg.sealed && (typeof seg.sha256 !== 'string' || !SHA256_RE.test(seg.sha256))) throw makeError('ERR_CORRUPT_MANIFEST', `Sealed segment ${seg.id} has invalid sha256`)
  if (!seg.typeCounts || typeof seg.typeCounts !== 'object' || Array.isArray(seg.typeCounts)) throw makeError('ERR_CORRUPT_MANIFEST', `Segment ${seg.id} has invalid typeCounts`)
}

function validateManifestObject(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw makeError('ERR_CORRUPT_MANIFEST', 'Manifest must be a JSON object')
  if (manifest.version !== SEGMENT_MANIFEST_VERSION) throw makeError('ERR_CORRUPT_MANIFEST', `Unsupported manifest version: ${String(manifest.version)}`)
  if (typeof manifest.threadId !== 'string' || manifest.threadId.length === 0) throw makeError('ERR_CORRUPT_MANIFEST', 'Manifest missing valid threadId')
  if (!Number.isInteger(manifest.maxSegmentBytes) || manifest.maxSegmentBytes < 1) throw makeError('ERR_CORRUPT_MANIFEST', 'Manifest missing valid maxSegmentBytes')
  if (!Number.isInteger(manifest.sparseStride) || manifest.sparseStride < 1) throw makeError('ERR_CORRUPT_MANIFEST', 'Manifest missing valid sparseStride')
  if (!Array.isArray(manifest.segments)) throw makeError('ERR_CORRUPT_MANIFEST', 'Manifest segments must be an array')
  const seenIds = new Set()
  for (let i = 0; i < manifest.segments.length; i += 1) {
    validateSegmentEntry(manifest.segments[i], i)
    if (seenIds.has(manifest.segments[i].id)) throw makeError('ERR_CORRUPT_MANIFEST', `Duplicate segment id in manifest: ${manifest.segments[i].id}`)
    seenIds.add(manifest.segments[i].id)
  }
  return manifest
}

function validateSparseEntries(entries, sparsePath) {
  if (!Array.isArray(entries)) {
    throw makeError('ERR_CORRUPT_SPARSE_INDEX', `Sparse index is not an array: ${sparsePath}`)
  }
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]
    if (!e || typeof e !== 'object' || !Number.isInteger(e.byteOffset) || e.byteOffset < 0 || !Number.isInteger(e.lineLen) || e.lineLen < 0) {
      throw makeError('ERR_CORRUPT_SPARSE_INDEX', `Invalid sparse index entry at ${i} in ${sparsePath}`)
    }
  }
  return entries
}

function finalizeSparseEntries(sparse, lastEntry) {
  if (lastEntry && (sparse.length === 0 || sparse[sparse.length - 1].byteOffset !== lastEntry.byteOffset)) {
    sparse.push(lastEntry)
  }
  return sparse
}

function scanBufferLinesIntoMeta(buf, segId, sparseStride) {
  const meta = createEmptySegmentMeta(segId)
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
  const sparse = []
  let lastEntry = null
  let offset = 0
  let eventIdx = 0

  while (offset < buf.length) {
    const nlIdx = buf.indexOf(0x0a, offset)
    const end = nlIdx === -1 ? buf.length : nlIdx + 1
    const lineLen = end - offset
    const trimmed = buf.subarray(offset, nlIdx === -1 ? buf.length : nlIdx).toString('utf8').trim()
    if (trimmed.length > 0) {
      let record
      try {
        record = JSON.parse(trimmed)
      } catch (err) {
        throw makeError('ERR_CORRUPT_SEGMENT', `Corrupt JSONL line ${eventIdx + 1} in segment ${segId}: ${err.message}`, err)
      }
      const seq = extractRecordSeq(record)
      const ts = extractRecordTs(record)
      const type = extractRecordType(record)
      updateSegmentMeta(meta, { seq, ts, type, lineLen })
      const entry = { seq, ts, byteOffset: offset, lineLen, type }
      if (eventIdx === 0 || eventIdx % sparseStride === 0) sparse.push(entry)
      lastEntry = entry
      eventIdx += 1
    }
    offset = end
  }

  finalizeSparseEntries(sparse, lastEntry)
  Object.assign(meta, { byteSize: buf.length, sha256, sealed: true })
  return { meta, sparse }
}

function readFileNoFollow(filePath) {
  rejectSymlink(filePath)
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | OPEN_NOFOLLOW)
  try { return fs.readFileSync(fd) } finally { fs.closeSync(fd) }
}

function computeFileHashAndSize(filePath) {
  rejectSymlink(filePath)
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | OPEN_NOFOLLOW)
  const hash = crypto.createHash('sha256')
  const buf = Buffer.allocUnsafe(LEGACY_CHUNK_BYTES)
  let byteSize = 0
  try {
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) {
      hash.update(buf.subarray(0, n)); byteSize += n
    }
  } finally { fs.closeSync(fd) }
  return { sha256: hash.digest('hex'), byteSize }
}

function readSparseFromDisk(sparsePath) {
  rejectSymlink(sparsePath)
  let raw
  try { raw = readFileNoFollow(sparsePath).toString('utf8') } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch (err) {
    throw makeError('ERR_CORRUPT_SPARSE_INDEX', `Corrupt sparse index JSON: ${sparsePath}`, err)
  }
  return validateSparseEntries(parsed, sparsePath)
}

function isMonotonicField(sparse, field) {
  let prev = null
  for (let i = 0; i < sparse.length; i += 1) {
    const v = sparse[i][field]
    if (typeof v !== 'number' || !Number.isFinite(v) || (prev !== null && v < prev)) return false
    prev = v
  }
  return sparse.length > 0
}

function computeSparseWindow(sparse, fileByteSize, { sinceSeq, untilSeq, sinceTs, untilTs }) {
  if (!Array.isArray(sparse) || sparse.length === 0) return { startOffset: 0, endOffset: fileByteSize }
  let startOffset = 0
  let endOffset = fileByteSize

  const hasSeq = (sinceSeq !== null && sinceSeq !== undefined) || (untilSeq !== null && untilSeq !== undefined)
  const hasTs = (sinceTs !== null && sinceTs !== undefined) || (untilTs !== null && untilTs !== undefined)
  const canUseSeq = hasSeq && isMonotonicField(sparse, 'seq')
  const canUseTs = !canUseSeq && hasTs && isMonotonicField(sparse, 'ts')
  const field = canUseSeq ? 'seq' : canUseTs ? 'ts' : null
  const lowerVal = canUseSeq ? sinceSeq : canUseTs ? sinceTs : null
  const upperVal = canUseSeq ? untilSeq : canUseTs ? untilTs : null

  if (field) {
    if (lowerVal !== null && lowerVal !== undefined) {
      let lo = 0
      let hi = sparse.length - 1
      let idx = 0
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (sparse[mid][field] < lowerVal) { idx = mid; lo = mid + 1 } else { hi = mid - 1 }
      }
      startOffset = sparse[idx].byteOffset
    }
    if (upperVal !== null && upperVal !== undefined) {
      let lo = 0
      let hi = sparse.length - 1
      let upperIdx = sparse.length
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (sparse[mid][field] > upperVal) { upperIdx = mid; hi = mid - 1 } else { lo = mid + 1 }
      }
      if (upperIdx < sparse.length) endOffset = sparse[upperIdx].byteOffset
    }
  }

  return { startOffset, endOffset: Math.min(fileByteSize, Math.max(startOffset, endOffset)) }
}

function recordMatchesFilters(record, f) {
  if (f.typeSet && !f.typeSet.has(extractRecordType(record))) return false
  if (f.hasSinceSeq || f.hasUntilSeq) {
    const seq = extractRecordSeq(record)
    if (seq === null || (f.hasSinceSeq && seq < f.sinceSeq) || (f.hasUntilSeq && seq > f.untilSeq)) return false
  }
  if (f.hasSinceTs || f.hasUntilTs) {
    const ts = extractRecordTs(record)
    if (ts === null || (f.hasSinceTs && ts < f.sinceTs) || (f.hasUntilTs && ts > f.untilTs)) return false
  }
  return true
}

function parseMatchingRecordsFromText(text, filters, results, maxLimit) {
  let pos = 0
  while (pos < text.length && results.length < maxLimit) {
    const nl = text.indexOf('\n', pos)
    const line = (nl === -1 ? text.slice(pos) : text.slice(pos, nl)).trim()
    pos = nl === -1 ? text.length : nl + 1
    if (!line) continue
    const record = JSON.parse(line)
    if (recordMatchesFilters(record, filters)) results.push(record)
  }
}

function pushExpectedMismatch(mismatches, seg, expected, actual, reason) {
  if (expected !== actual) mismatches.push({ id: seg.id, file: seg.file, expected, actual, reason })
}

// --- Path & Layout Helpers ---

export const getThreadEventsDir = (threadDir) => path.join(threadDir, EVENTS_SUBDIR)
export const getManifestPath = (threadDir) => path.join(getThreadEventsDir(threadDir), MANIFEST_FILENAME)

export function hasSegmentedEvents(threadDir) {
  try {
    const eventsStat = fs.lstatSync(getThreadEventsDir(threadDir))
    if (eventsStat.isSymbolicLink() || !eventsStat.isDirectory()) return false
    const stat = fs.lstatSync(getManifestPath(threadDir))
    return !stat.isSymbolicLink() && stat.isFile()
  } catch {
    return false
  }
}

export function loadManifest(threadDir) {
  rejectSymlinksOnEventsDir(threadDir)
  const manifestPath = getManifestPath(threadDir)
  rejectSymlink(manifestPath)
  let raw
  try {
    raw = readFileNoFollow(manifestPath).toString('utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw makeError('ERR_CORRUPT_MANIFEST', `Corrupt manifest JSON at ${manifestPath}: ${err.message}`, err)
  }
  return validateManifestObject(parsed)
}

export function saveManifest(threadDir, manifest) {
  validateManifestObject(manifest)
  ensureEventsDir(threadDir)
  const manifestPath = getManifestPath(threadDir)
  writeAtomic0600(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return manifestPath
}

// --- Append & Seal ---

export function appendSegmentedEvent(threadDir, threadId, record, opts = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw makeError('ERR_INVALID_RECORD', 'Event record must be a non-null JSON object')
  }
  const eventsDir = ensureEventsDir(threadDir)
  const maxSegmentBytes = Number.isInteger(opts.maxSegmentBytes) && opts.maxSegmentBytes > 0
    ? opts.maxSegmentBytes
    : DEFAULT_MAX_SEGMENT_BYTES
  const sparseStride = Number.isInteger(opts.sparseStride) && opts.sparseStride > 0
    ? opts.sparseStride
    : DEFAULT_SPARSE_STRIDE

  let manifest = loadManifest(threadDir) || { version: SEGMENT_MANIFEST_VERSION, threadId: String(threadId || 'default'), maxSegmentBytes, sparseStride, segments: [] }

  const lineBuf = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8')
  let rotated = false
  let sealedSegmentId = null
  let active = manifest.segments[manifest.segments.length - 1] || null

  if (active && !active.sealed && active.byteSize > 0 && active.byteSize + lineBuf.length > manifest.maxSegmentBytes) {
    sealSegment(threadDir, active.id)
    manifest = loadManifest(threadDir)
    sealedSegmentId = active.id
    active = null
    rotated = true
  }

  if (!active || active.sealed) {
    const nextId = manifest.segments.length > 0 ? manifest.segments[manifest.segments.length - 1].id + 1 : 1
    active = createEmptySegmentMeta(nextId)
    manifest.segments.push(active)
  }

  const segPath = path.join(eventsDir, active.file)
  rejectSymlink(segPath)
  const fd = fs.openSync(segPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | OPEN_NOFOLLOW, 0o600)
  const byteOffset = active.byteSize
  const eventIdx = active.eventCount
  try {
    writeAllSync(fd, lineBuf)
  } finally {
    fs.closeSync(fd)
  }
  chmod0600(segPath)

  const seq = extractRecordSeq(record)
  const ts = extractRecordTs(record)
  const type = extractRecordType(record)
  updateSegmentMeta(active, { seq, ts, type, lineLen: lineBuf.length })

  if (eventIdx === 0 || eventIdx % manifest.sparseStride === 0) {
    const sparsePath = path.join(eventsDir, sparseFilename(active.id))
    const sparse = eventIdx > 0 ? (readSparseFromDisk(sparsePath) || []) : []
    sparse.push({ seq, ts, byteOffset, lineLen: lineBuf.length, type })
    writeAtomic0600(sparsePath, `${JSON.stringify(sparse)}\n`)
  }

  saveManifest(threadDir, manifest)
  return { segmentId: active.id, file: active.file, byteOffset, lineLen: lineBuf.length, rotated, sealedSegmentId }
}

export function sealSegment(threadDir, segId) {
  const manifest = loadManifest(threadDir)
  if (!manifest) throw makeError('ERR_MISSING_MANIFEST', `No manifest found in ${getThreadEventsDir(threadDir)}`)
  const targetId = parseSegId(segId)
  const idx = manifest.segments.findIndex((s) => s.id === targetId)
  if (idx === -1) throw makeError('ERR_SEGMENT_NOT_FOUND', `Segment ${targetId} not found in manifest`)
  const existing = manifest.segments[idx]
  if (existing.sealed) return existing

  const eventsDir = getThreadEventsDir(threadDir)
  const { meta, sparse } = scanBufferLinesIntoMeta(readFileNoFollow(path.join(eventsDir, existing.file)), existing.id, manifest.sparseStride)
  meta.file = existing.file
  meta.compressed = false
  writeAtomic0600(path.join(eventsDir, sparseFilename(existing.id)), `${JSON.stringify(sparse)}\n`)
  manifest.segments[idx] = meta
  saveManifest(threadDir, manifest)
  return meta
}

// --- Integrity Verification & Cold Tiering ---

export function verifyManifestIntegrity(threadDir, opts = {}) {
  const mismatches = []
  const missing = []
  const corrupt = []
  let checked = 0
  const checkSparse = opts.checkSparse !== false

  let eventsDir
  let manifest
  try {
    rejectSymlinksOnEventsDir(threadDir)
    eventsDir = getThreadEventsDir(threadDir)
    const manifestPath = getManifestPath(threadDir)
    rejectSymlink(manifestPath)
    if (!fs.existsSync(manifestPath)) {
      missing.push({ id: null, file: MANIFEST_FILENAME, reason: 'manifest.json not found' })
      return { ok: false, checked, mismatches, missing, corrupt }
    }
    manifest = loadManifest(threadDir)
  } catch (err) {
    corrupt.push({ id: null, file: MANIFEST_FILENAME, reason: err.message })
    return { ok: false, checked, mismatches, missing, corrupt }
  }

  for (const seg of manifest.segments) {
    checked += 1
    const segPath = path.join(eventsDir, seg.file)
    try { rejectSymlink(segPath) } catch (err) {
      corrupt.push({ id: seg.id, file: seg.file, reason: err.message })
      continue
    }
    if (!fs.existsSync(segPath)) {
      missing.push({ id: seg.id, file: seg.file, reason: 'segment file missing' })
      continue
    }

    if (seg.compressed) {
      let decompressed
      try {
        decompressed = zlib.gunzipSync(readFileNoFollow(segPath))
      } catch (err) {
        corrupt.push({ id: seg.id, file: seg.file, reason: `gzip decompress failed: ${err.message}` })
        continue
      }
      const actualSha = crypto.createHash('sha256').update(decompressed).digest('hex')
      pushExpectedMismatch(mismatches, seg, seg.sha256, actualSha, 'decompressed sha256 mismatch')
      pushExpectedMismatch(mismatches, seg, seg.byteSize, decompressed.length, 'decompressed byteSize mismatch')
    } else if (seg.sealed) {
      try {
        const { sha256, byteSize } = computeFileHashAndSize(segPath)
        pushExpectedMismatch(mismatches, seg, seg.sha256, sha256, 'sha256 mismatch')
        pushExpectedMismatch(mismatches, seg, seg.byteSize, byteSize, 'byteSize mismatch')
      } catch (err) {
        corrupt.push({ id: seg.id, file: seg.file, reason: err.message })
      }
    } else {
      try {
        pushExpectedMismatch(mismatches, seg, seg.byteSize, fs.lstatSync(segPath).size, 'active segment byteSize mismatch')
      } catch (err) {
        corrupt.push({ id: seg.id, file: seg.file, reason: err.message })
      }
    }

    if (checkSparse && seg.sealed) {
      const sFile = sparseFilename(seg.id)
      try {
        if (readSparseFromDisk(path.join(eventsDir, sFile)) === null) {
          missing.push({ id: seg.id, file: sFile, reason: 'sparse index missing' })
        }
      } catch (err) {
        corrupt.push({ id: seg.id, file: sFile, reason: err.message })
      }
    }
  }

  return { ok: mismatches.length === 0 && missing.length === 0 && corrupt.length === 0, checked, mismatches, missing, corrupt }
}

export function archiveColdSegments(threadDir, opts = {}) {
  const olderThanMs = Number.isFinite(opts.olderThanMs) && opts.olderThanMs >= 0 ? opts.olderThanMs : DEFAULT_COLD_ARCHIVE_AGE_MS
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const archived = []
  const skipped = []
  const errors = []

  const manifest = loadManifest(threadDir)
  if (!manifest) return { archived, skipped, errors }
  const eventsDir = getThreadEventsDir(threadDir)

  for (const seg of manifest.segments) {
    if (!seg.sealed) { skipped.push({ id: seg.id, file: seg.file, reason: 'unsealed' }); continue }
    if (seg.compressed) { skipped.push({ id: seg.id, file: seg.file, reason: 'already_compressed' }); continue }
    if (seg.tsMax === null || seg.tsMax === undefined) { skipped.push({ id: seg.id, file: seg.file, reason: 'missing_tsMax' }); continue }
    if (nowMs - seg.tsMax < olderThanMs) { skipped.push({ id: seg.id, file: seg.file, reason: 'not_old_enough' }); continue }

    const srcPath = path.join(eventsDir, seg.file)
    const gzFile = `${seg.file}.gz`
    const gzPath = path.join(eventsDir, gzFile)

    try {
      rejectSymlink(srcPath)
      rejectSymlink(gzPath)
      const rawBuf = readFileNoFollow(srcPath)
      const srcSha = crypto.createHash('sha256').update(rawBuf).digest('hex')
      if (srcSha !== seg.sha256) {
        errors.push({ id: seg.id, file: seg.file, reason: `source sha256 mismatch before archive: ${srcSha}` })
        continue
      }

      const gzBuf = zlib.gzipSync(rawBuf, { level: 6 })
      writeAtomic0600(gzPath, gzBuf)

      const verified = zlib.gunzipSync(readFileNoFollow(gzPath))
      const verifiedSha = crypto.createHash('sha256').update(verified).digest('hex')
      if (verifiedSha !== seg.sha256 || verified.length !== seg.byteSize) {
        try { fs.unlinkSync(gzPath) } catch { /* ignore */ }
        errors.push({ id: seg.id, file: seg.file, reason: 'compressed verification failed; original preserved' })
        continue
      }

      const prev = { file: seg.file, compressed: seg.compressed, compressedByteSize: seg.compressedByteSize }
      seg.file = gzFile
      seg.compressed = true
      seg.compressedByteSize = gzBuf.length
      try {
        saveManifest(threadDir, manifest)
      } catch (saveErr) {
        seg.file = prev.file
        seg.compressed = prev.compressed
        if (prev.compressedByteSize === undefined) delete seg.compressedByteSize
        else seg.compressedByteSize = prev.compressedByteSize
        try { fs.unlinkSync(gzPath) } catch { /* ignore */ }
        throw saveErr
      }
      fs.unlinkSync(srcPath)
      archived.push({ id: seg.id, from: prev.file, file: gzFile, originalBytes: rawBuf.length, compressedBytes: gzBuf.length })
    } catch (err) {
      errors.push({ id: seg.id, file: seg.file, reason: err.message })
    }
  }

  return { archived, skipped, errors }
}

// --- Reads (Aligned Range & Pruned Window Queries) ---

export function readSegmentRange(segPath, startOffset, length) {
  if (!Number.isInteger(startOffset) || startOffset < 0) throw makeError('ERR_INVALID_RANGE', `Invalid startOffset: ${startOffset}`)
  if (!Number.isInteger(length) || length < 0) throw makeError('ERR_INVALID_RANGE', `Invalid length: ${length}`)
  if (length === 0) return ''
  rejectSymlink(segPath)
  const fd = fs.openSync(segPath, fs.constants.O_RDONLY | OPEN_NOFOLLOW)
  const buf = Buffer.allocUnsafe(length)
  let totalRead = 0
  try {
    for (let n = fs.readSync(fd, buf, 0, length, startOffset); n > 0 && totalRead < length; n = totalRead < length ? fs.readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead) : 0) {
      totalRead += n
    }
  } finally { fs.closeSync(fd) }
  return buf.subarray(0, totalRead).toString('utf8')
}

export function readSparseIndex(threadDir, segId) {
  const manifest = loadManifest(threadDir)
  if (!manifest) return null
  const targetId = parseSegId(segId)
  if (!manifest.segments.some((s) => s.id === targetId)) {
    throw makeError('ERR_SEGMENT_NOT_FOUND', `Segment ${targetId} not found in manifest`)
  }
  return readSparseFromDisk(path.join(getThreadEventsDir(threadDir), sparseFilename(targetId)))
}

export function querySegmentedEvents(threadDir, opts = {}) {
  const manifest = loadManifest(threadDir)
  if (!manifest) return []

  const sinceTs = opts.sinceTs ?? null
  const untilTs = opts.untilTs ?? null
  const sinceSeq = opts.sinceSeq ?? null
  const untilSeq = opts.untilSeq ?? null
  const typeSet = Array.isArray(opts.types) && opts.types.length > 0 ? new Set(opts.types) : null
  const maxLimit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : Infinity
  const filters = {
    sinceTs, untilTs, sinceSeq, untilSeq, typeSet,
    hasSinceTs: sinceTs !== null && sinceTs !== undefined,
    hasUntilTs: untilTs !== null && untilTs !== undefined,
    hasSinceSeq: sinceSeq !== null && sinceSeq !== undefined,
    hasUntilSeq: untilSeq !== null && untilSeq !== undefined
  }
  const stats = { scanned: 0, pruned: 0, decompressed: 0, bytesRead: 0 }
  const results = []
  const eventsDir = getThreadEventsDir(threadDir)

  for (const seg of manifest.segments) {
    if (results.length >= maxLimit) break
    const outOfRange =
      (filters.hasSinceTs && seg.tsMax !== null && seg.tsMax < sinceTs) ||
      (filters.hasUntilTs && seg.tsMin !== null && seg.tsMin > untilTs) ||
      (filters.hasSinceSeq && seg.seqEnd !== null && seg.seqEnd < sinceSeq) ||
      (filters.hasUntilSeq && seg.seqStart !== null && seg.seqStart > untilSeq) ||
      (typeSet && seg.typeCounts && ![...typeSet].some((t) => (seg.typeCounts[t] || 0) > 0))
    if (outOfRange) { stats.pruned += 1; continue }

    stats.scanned += 1
    const segPath = path.join(eventsDir, seg.file)
    if (seg.compressed) {
      const gzBuf = readFileNoFollow(segPath)
      stats.decompressed += 1
      stats.bytesRead += gzBuf.length
      parseMatchingRecordsFromText(zlib.gunzipSync(gzBuf).toString('utf8'), filters, results, maxLimit)
    } else {
      const sparse = readSparseFromDisk(path.join(eventsDir, sparseFilename(seg.id)))
      const { startOffset, endOffset } = computeSparseWindow(sparse, seg.byteSize, filters)
      const readLen = Math.max(0, endOffset - startOffset)
      if (readLen > 0) {
        const text = readSegmentRange(segPath, startOffset, readLen)
        stats.bytesRead += Buffer.byteLength(text, 'utf8')
        parseMatchingRecordsFromText(text, filters, results, maxLimit)
      }
    }
  }

  if (typeof opts.onStats === 'function') opts.onStats(stats)
  return results
}

// --- Non-Destructive Legacy Migration ---

export function migrateLegacyEventsFile(threadDir, threadId, opts = {}) {
  rejectSymlink(threadDir)
  const legacyPath = path.join(threadDir, 'events.jsonl')
  rejectSymlink(legacyPath)
  if (!fs.existsSync(legacyPath)) throw makeError('ENOENT', `Legacy events.jsonl not found: ${legacyPath}`)
  if (hasSegmentedEvents(threadDir) && !opts.overwrite) {
    throw makeError('ERR_ALREADY_MIGRATED', `Segmented manifest already exists at ${getManifestPath(threadDir)}`)
  }

  const maxSegmentBytes = Number.isInteger(opts.maxSegmentBytes) && opts.maxSegmentBytes > 0 ? opts.maxSegmentBytes : DEFAULT_MAX_SEGMENT_BYTES
  const sparseStride = Number.isInteger(opts.sparseStride) && opts.sparseStride > 0 ? opts.sparseStride : DEFAULT_SPARSE_STRIDE
  const verifyAfter = opts.verifyAfter !== false
  const eventsDir = ensureEventsDir(threadDir)
  const manifest = { version: SEGMENT_MANIFEST_VERSION, threadId: String(threadId || 'default'), maxSegmentBytes, sparseStride, segments: [] }

  let curId = 0
  let curMeta = null
  let curFd = null
  let curHash = null
  let curSparse = []
  let curLastEntry = null
  let curEventIdx = 0
  let migratedEvents = 0
  let skippedLines = 0
  let totalBytes = 0

  const closeAndSealCurrent = () => {
    if (!curMeta) return
    if (curFd !== null) { fs.fsyncSync(curFd); fs.closeSync(curFd); curFd = null }
    chmod0600(path.join(eventsDir, curMeta.file))
    finalizeSparseEntries(curSparse, curLastEntry)
    curMeta.sha256 = curHash.digest('hex')
    curMeta.sealed = true
    writeAtomic0600(path.join(eventsDir, sparseFilename(curMeta.id)), `${JSON.stringify(curSparse)}\n`)
    manifest.segments.push(curMeta)
    curMeta = null; curHash = null; curSparse = []; curLastEntry = null; curEventIdx = 0
  }

  const openNextSegment = () => {
    curId += 1
    curMeta = createEmptySegmentMeta(curId)
    curHash = crypto.createHash('sha256')
    curSparse = []; curLastEntry = null; curEventIdx = 0
    const segPath = path.join(eventsDir, curMeta.file)
    rejectSymlink(segPath)
    curFd = fs.openSync(segPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | OPEN_NOFOLLOW, 0o600)
  }

  const writeRecordLine = (rawLineBuf) => {
    const trimmed = rawLineBuf.toString('utf8').trim()
    if (!trimmed) return
    let record
    try { record = JSON.parse(trimmed) } catch { skippedLines += 1; return }
    if (!record || typeof record !== 'object' || Array.isArray(record)) { skippedLines += 1; return }
    const lineBuf = rawLineBuf[rawLineBuf.length - 1] === 0x0a ? rawLineBuf : Buffer.concat([rawLineBuf, Buffer.from('\n')])
    if (curMeta && curMeta.byteSize > 0 && curMeta.byteSize + lineBuf.length > maxSegmentBytes) closeAndSealCurrent()
    if (!curMeta) openNextSegment()

    const byteOffset = curMeta.byteSize
    writeAllSync(curFd, lineBuf)
    curHash.update(lineBuf)

    const seq = extractRecordSeq(record)
    const ts = extractRecordTs(record)
    const type = extractRecordType(record)
    updateSegmentMeta(curMeta, { seq, ts, type, lineLen: lineBuf.length })
    const entry = { seq, ts, byteOffset, lineLen: lineBuf.length, type }
    if (curEventIdx === 0 || curEventIdx % sparseStride === 0) curSparse.push(entry)
    curLastEntry = entry
    curEventIdx += 1
    migratedEvents += 1
    totalBytes += lineBuf.length
  }

  const srcFd = fs.openSync(legacyPath, fs.constants.O_RDONLY | OPEN_NOFOLLOW)
  const chunkBuf = Buffer.allocUnsafe(LEGACY_CHUNK_BYTES)
  let carry = Buffer.alloc(0)
  try {
    while (true) {
      const n = fs.readSync(srcFd, chunkBuf, 0, chunkBuf.length, null)
      if (n === 0) break
      const combined = carry.length > 0 ? Buffer.concat([carry, chunkBuf.subarray(0, n)]) : chunkBuf.subarray(0, n)
      let start = 0
      while (start < combined.length) {
        const nl = combined.indexOf(0x0a, start)
        if (nl === -1) break
        writeRecordLine(combined.subarray(start, nl + 1))
        start = nl + 1
      }
      carry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0)
    }
    if (carry.length > 0) writeRecordLine(carry)
    closeAndSealCurrent()
  } catch (err) {
    if (curFd !== null) { try { fs.closeSync(curFd) } catch { /* ignore */ } }
    throw err
  } finally {
    fs.closeSync(srcFd)
  }

  saveManifest(threadDir, manifest)
  const verification = verifyAfter ? verifyManifestIntegrity(threadDir) : null
  return { ok: verification ? verification.ok : true, threadId: manifest.threadId, legacyPath, legacyDeleted: false, migratedEvents, skippedLines, segments: manifest.segments.length, totalBytes, verification }
}

// --- Corrupt Manifest Recovery ---

export function recoverManifest(threadDir, opts = {}) {
  rejectSymlinksOnEventsDir(threadDir)
  const eventsDir = getThreadEventsDir(threadDir)
  if (!fs.existsSync(eventsDir)) throw makeError('ENOENT', `Events directory not found: ${eventsDir}`)

  const manifestPath = getManifestPath(threadDir)
  let backupPath = null
  if (fs.existsSync(manifestPath)) {
    rejectSymlink(manifestPath)
    backupPath = path.join(eventsDir, `${MANIFEST_FILENAME}.corrupt.${Date.now()}.bak`)
    writeAtomic0600(backupPath, readFileNoFollow(manifestPath))
    fs.unlinkSync(manifestPath)
  }

  const maxSegmentBytes = Number.isInteger(opts.maxSegmentBytes) && opts.maxSegmentBytes > 0 ? opts.maxSegmentBytes : DEFAULT_MAX_SEGMENT_BYTES
  const sparseStride = Number.isInteger(opts.sparseStride) && opts.sparseStride > 0 ? opts.sparseStride : DEFAULT_SPARSE_STRIDE
  const candidates = []
  const skippedFiles = []

  for (const name of fs.readdirSync(eventsDir)) {
    const match = name.match(SEG_FILE_RE)
    if (!match) {
      if (!SPARSE_FILE_RE.test(name) && !name.startsWith(`${MANIFEST_FILENAME}.corrupt.`)) skippedFiles.push(name)
      continue
    }
    if (fs.lstatSync(path.join(eventsDir, name)).isSymbolicLink()) { skippedFiles.push(name); continue }
    candidates.push({ id: Number.parseInt(match[1], 10), file: name, compressed: Boolean(match[2]) })
  }

  candidates.sort((a, b) => a.id - b.id || Number(a.compressed) - Number(b.compressed))
  const segments = []
  const seenIds = new Set()

  for (const cand of candidates) {
    if (seenIds.has(cand.id)) { skippedFiles.push(cand.file); continue }
    const rawDiskBuf = readFileNoFollow(path.join(eventsDir, cand.file))
    const uncompressed = cand.compressed ? zlib.gunzipSync(rawDiskBuf) : rawDiskBuf
    const { meta, sparse } = scanBufferLinesIntoMeta(uncompressed, cand.id, sparseStride)
    meta.file = cand.file
    meta.compressed = cand.compressed
    if (cand.compressed) meta.compressedByteSize = rawDiskBuf.length
    writeAtomic0600(path.join(eventsDir, sparseFilename(cand.id)), `${JSON.stringify(sparse)}\n`)
    segments.push(meta)
    seenIds.add(cand.id)
  }

  const manifest = { version: SEGMENT_MANIFEST_VERSION, threadId: String(opts.threadId || path.basename(threadDir) || 'default'), maxSegmentBytes, sparseStride, segments }
  saveManifest(threadDir, manifest)
  return { manifest, backupPath, recoveredSegments: segments.length, skippedFiles }
}
