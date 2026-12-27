/**
 * tests/v173-event-index-cursor.test.mjs — Per-Thread Sidecar Cursor Index & Event-Index Upgrade
 *
 * Covers:
 *   1. 2.5 MB synthetic `events.jsonl` (> 1 MiB blind spot eliminated): exact `totalEvents`,
 *      `typeCounts`, secret redaction, `0o600` perms, oldest/newest queries & sparse anchors
 *   2. Incremental append: exact cursor offset progression & `bytesRead` == appended bytes
 *   3. Partial trailing line (no `\n`): cursor holds before partial write, picks it up once completed
 *   4. Truncation, `headHash` prefix rewrite, and < 512B -> >= 512B growth handling
 *   5. Corrupt / tampered sidecar `events/index.json`: auto-rebuilds without mutating `events.jsonl`
 *   6. `persist: false` (`--no-persist`): writes zero sidecar and zero `.event-index.json`
 *   7. Read-only directory fail-open & symlink rejection (threadDir, events.jsonl, events/, index.json)
 *   8. `lookupThreadSparseOffset` binary-search & exact byte-range verification (+ non-monotonic fallback)
 *   9. Async zero-sync-fs invariant on `refreshThreadSidecarIndexAsync`
 *  10. Duck-typed segmented layout (`events/manifest.json` + `.jsonl.gz` + active `.jsonl`)
 */

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import {
  EVENT_INDEX_VERSION,
  getCrossThreadEventIndexPath,
  getThreadSidecarIndexPath,
  loadThreadSidecarIndex,
  lookupThreadSparseOffset,
  queryCrossThreadEvents,
  refreshCrossThreadEventIndex,
  refreshCrossThreadEventIndexAsync,
  refreshThreadSidecarIndex,
  refreshThreadSidecarIndexAsync
} from '../worker/orchestrator/event-index-store.mjs'
import {
  DEFAULT_CHUNK_BYTES,
  HEAD_HASH_BYTES,
  SIDECAR_INDEX_VERSION
} from '../worker/orchestrator/event-sidecar-index.mjs'

function makeTempDir(prefix = 'cond-v173-idx-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeEventLine({ seq, ts, threadId, type = 'step.completed', title = 'ok', padLen = 0, error = '' }) {
  const payload = {
    title: padLen > 0 ? `${title} ${'x'.repeat(padLen)}` : title,
    agentId: 'codex',
    status: type === 'step.failed' ? 'failed' : 'done'
  }
  if (error) payload.error = error
  return `${JSON.stringify({ seq, ts, threadId, type, worktreeName: 'repo-big', payload })}\n`
}

function readExactLine(filePath, sparseEntry) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(sparseEntry.lineLen)
    const n = fs.readSync(fd, buf, 0, sparseEntry.lineLen, sparseEntry.byteOffset)
    return JSON.parse(buf.subarray(0, n).toString('utf8').trim())
  } finally {
    fs.closeSync(fd)
  }
}

test('2.5 MB events.jsonl (> 1 MiB) indexes every event with zero blind spot, 0600 perms, and secret redaction', () => {
  const baseDir = makeTempDir('v173-big-')
  const threadId = 'th_big_25mb'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const syntheticSecret = ['sk', 'live', 'v173cursorSecret998877'].join('_')
  const baseTs = Date.now() - 10_000_000

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    const totalCount = 1600
    const chunks = []
    let expectedFailed = 0
    let expectedStalled = 0
    for (let i = 1; i <= totalCount; i += 1) {
      let type = 'step.completed'
      let title = `MID_EVENT_${i}`
      let error = ''
      if (i === 1) {
        title = `OLDEST_HEAD_EVENT_${i} token=${syntheticSecret}`
      } else if (i === totalCount) {
        title = `NEWEST_TAIL_EVENT_${i}`
      } else if (i % 40 === 0) {
        type = 'step.failed'
        error = `err_${i}`
        expectedFailed += 1
      } else if (i % 100 === 0) {
        type = 'job.stalled'
        expectedStalled += 1
      }
      chunks.push(makeEventLine({ seq: i, ts: baseTs + i * 1000, threadId, type, title, padLen: 1500, error }))
    }
    const content = chunks.join('')
    const fileBytes = Buffer.byteLength(content, 'utf8')
    assert.ok(fileBytes > 2.4 * 1024 * 1024, `expected > 2.4 MB fixture, got ${fileBytes} bytes`)
    fs.writeFileSync(eventsPath, content, 'utf8')

    // 1. Default maxEntriesPerThread=500 still tracks ALL 1600 totalEvents & typeCounts & full sparseOffsets
    const sidecarRes = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(sidecarRes.ok, true)
    assert.equal(sidecarRes.sourceMode, 'legacy')
    assert.equal(sidecarRes.rebuilt, true)
    assert.equal(sidecarRes.incremental, false)
    assert.equal(sidecarRes.bytesRead, fileBytes)
    assert.equal(sidecarRes.persisted, true)
    assert.equal(DEFAULT_CHUNK_BYTES, 262_144)

    const sidecarPath = getThreadSidecarIndexPath(threadDir)
    assert.equal(fs.existsSync(sidecarPath), true)
    assert.equal(fs.statSync(sidecarPath).mode & 0o777, 0o600, 'sidecar index must be 0o600')

    const sidecar = sidecarRes.sidecar
    assert.equal(sidecar.version, SIDECAR_INDEX_VERSION)
    assert.equal(sidecar.totalEvents, totalCount)
    assert.equal(sidecar.fileSize, fileBytes)
    assert.equal(sidecar.lastIndexedOffset, fileBytes)
    assert.equal(sidecar.typeCounts['step.failed'], expectedFailed)
    assert.equal(sidecar.typeCounts['job.stalled'], expectedStalled)
    assert.equal(sidecar.typeCounts['step.completed'], totalCount - expectedFailed - expectedStalled)
    assert.equal(sidecar.recentEvents.length, 500)

    const expectedHeadHash = crypto
      .createHash('sha256')
      .update(Buffer.from(content, 'utf8').subarray(0, HEAD_HASH_BYTES))
      .digest('hex')
    assert.equal(sidecar.headHash, expectedHeadHash)

    // Oldest event (byte 0) and newest event (tail) both reachable via sparse index
    const oldestAnchor = lookupThreadSparseOffset(threadDir, { seq: 1 })
    const newestAnchor = lookupThreadSparseOffset(threadDir, { seq: totalCount })
    assert.equal(oldestAnchor.byteOffset, 0)
    assert.equal(readExactLine(eventsPath, oldestAnchor).seq, 1)
    assert.equal(readExactLine(eventsPath, newestAnchor).seq, totalCount)

    // 2. Cross-thread query with maxEntriesPerThread=2000 finds BOTH oldest and newest events (no 1 MiB drop!)
    const fullQuery = queryCrossThreadEvents({ threadsBaseDir: baseDir, maxEntriesPerThread: 2000, limit: 200 })
    assert.equal(fullQuery.ok, true)
    assert.equal(fullQuery.totalMatched, totalCount)
    assert.equal(fullQuery.stats.failedSteps, expectedFailed)
    assert.equal(fullQuery.stats.stalledJobs, expectedStalled)

    const oldestQuery = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      maxEntriesPerThread: 2000,
      untilTs: baseTs + 2000
    })
    assert.equal(oldestQuery.totalMatched, 2)
    assert.ok(oldestQuery.events.some((e) => e.title.includes('OLDEST_HEAD_EVENT_1')))

    const newestQuery = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      maxEntriesPerThread: 2000,
      sinceTs: baseTs + (totalCount - 1) * 1000
    })
    assert.equal(newestQuery.totalMatched, 2)
    assert.ok(newestQuery.events.some((e) => e.title.includes(`NEWEST_TAIL_EVENT_${totalCount}`)))

    // Secret redaction in both sidecar & .event-index.json
    const globalIndexPath = getCrossThreadEventIndexPath(baseDir)
    assert.equal(fs.statSync(globalIndexPath).mode & 0o777, 0o600)
    const sidecarDisk = fs.readFileSync(sidecarPath, 'utf8')
    const globalDisk = fs.readFileSync(globalIndexPath, 'utf8')
    assert.equal(sidecarDisk.includes(syntheticSecret), false)
    assert.equal(globalDisk.includes(syntheticSecret), false)
    assert.match(globalDisk, /REDACTED/)
    assert.equal(JSON.parse(globalDisk).version, EVENT_INDEX_VERSION)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('incremental append reads ONLY newly appended bytes and advances cursor offset cleanly', () => {
  const baseDir = makeTempDir('v173-inc-')
  const threadId = 'th_inc'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const baseTs = Date.now() - 100_000

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    const initialLines = Array.from({ length: 40 }, (_, i) =>
      makeEventLine({ seq: i + 1, ts: baseTs + i * 1000, threadId, title: `INIT_${i + 1}`, padLen: 120 })
    ).join('')
    fs.writeFileSync(eventsPath, initialLines, 'utf8')

    const first = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(first.rebuilt, true)
    assert.equal(first.sidecar.totalEvents, 40)
    const offsetAfterFirst = first.sidecar.lastIndexedOffset
    assert.equal(offsetAfterFirst, Buffer.byteLength(initialLines, 'utf8'))

    // Warm cache hit reads 0 bytes
    const warm = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(warm.cacheHit, true)
    assert.equal(warm.bytesRead, 0)

    // Append 3 lines -> ONLY those exact bytes are read
    const appended = [
      makeEventLine({ seq: 41, ts: baseTs + 41_000, threadId, type: 'step.failed', title: 'APPEND_41', error: 'boom' }),
      makeEventLine({ seq: 42, ts: baseTs + 42_000, threadId, title: 'APPEND_42' }),
      makeEventLine({ seq: 43, ts: baseTs + 43_000, threadId, title: 'APPEND_43' })
    ].join('')
    const appendedBytes = Buffer.byteLength(appended, 'utf8')
    fs.appendFileSync(eventsPath, appended, 'utf8')

    const inc = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(inc.ok, true)
    assert.equal(inc.incremental, true)
    assert.equal(inc.rebuilt, false)
    assert.equal(inc.bytesRead, appendedBytes, 'incremental refresh must read ONLY appended bytes')
    assert.equal(inc.sidecar.lastIndexedOffset, offsetAfterFirst + appendedBytes)
    assert.equal(inc.sidecar.totalEvents, 43)
    assert.equal(inc.sidecar.typeCounts['step.failed'], 1)
    assert.equal(inc.sidecar.lastErrorAt, baseTs + 41_000)

    // Verify cross-thread index also picks up the 3 appended lines cleanly
    const globalRes = refreshCrossThreadEventIndex({ threadsBaseDir: baseDir })
    assert.equal(globalRes.threadsRebuilt, 1)
    assert.equal(globalRes.index.threads[threadId].totalEvents, 43)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('partial trailing line stops cursor before torn write and completes cleanly once newline arrives', () => {
  const baseDir = makeTempDir('v173-partial-')
  const threadId = 'th_partial'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const baseTs = Date.now() - 10_000

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    const line1 = makeEventLine({ seq: 1, ts: baseTs, threadId, title: 'COMPLETE_1' })
    const line2Complete = makeEventLine({ seq: 2, ts: baseTs + 1000, threadId, title: 'COMPLETE_2' })
    const splitAt = Math.floor(line2Complete.length / 2)
    const partA = line2Complete.slice(0, splitAt)
    const partB = line2Complete.slice(splitAt)

    fs.writeFileSync(eventsPath, line1 + partA, 'utf8')
    const first = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(first.sidecar.totalEvents, 1)
    assert.equal(first.sidecar.lastIndexedOffset, Buffer.byteLength(line1, 'utf8'))
    assert.equal(first.sidecar.fileSize, Buffer.byteLength(line1 + partA, 'utf8'))

    // Finish the torn line (including trailing \n)
    fs.appendFileSync(eventsPath, partB, 'utf8')
    const second = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(second.incremental, true)
    assert.equal(second.rebuilt, false)
    assert.equal(second.bytesRead, Buffer.byteLength(line2Complete, 'utf8'))
    assert.equal(second.sidecar.totalEvents, 2)
    assert.equal(second.sidecar.lastIndexedOffset, Buffer.byteLength(line1 + line2Complete, 'utf8'))
    assert.equal(second.sidecar.recentEvents[1].title, 'COMPLETE_2')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('truncation, headHash prefix rewrite, and <512B -> >=512B growth behave accurately', () => {
  const baseDir = makeTempDir('v173-headhash-')
  const threadId = 'th_hash'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const baseTs = Date.now() - 50_000

  try {
    fs.mkdirSync(threadDir, { recursive: true })

    // 1. Small file (< 512 bytes) grows past 512 bytes -> incremental reuse works!
    const smallLine = makeEventLine({ seq: 1, ts: baseTs, threadId, title: 'SMALL_1' })
    assert.ok(Buffer.byteLength(smallLine, 'utf8') < HEAD_HASH_BYTES)
    fs.writeFileSync(eventsPath, smallLine, 'utf8')
    const r1 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(r1.sidecar.totalEvents, 1)

    const growth = Array.from({ length: 6 }, (_, i) =>
      makeEventLine({ seq: i + 2, ts: baseTs + (i + 1) * 1000, threadId, title: `GROW_${i + 2}`, padLen: 100 })
    ).join('')
    fs.appendFileSync(eventsPath, growth, 'utf8')
    const r2 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(r2.incremental, true, 'growing past 512B should still incrementally reuse prefix hash')
    assert.equal(r2.bytesRead, Buffer.byteLength(growth, 'utf8'))
    assert.equal(r2.sidecar.totalEvents, 7)

    // 2. Rewrite inside first 512 bytes while preserving/growing file size -> headHash mismatch forces rebuild!
    const rewritten = (smallLine.replace('SMALL_1', 'REWRT_1') + growth)
    assert.equal(Buffer.byteLength(rewritten, 'utf8'), Buffer.byteLength(smallLine + growth, 'utf8'))
    fs.writeFileSync(eventsPath, rewritten, 'utf8')
    const r3 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(r3.rebuilt, true, 'headHash mismatch must force full rebuild')
    assert.equal(r3.incremental, false)
    assert.equal(r3.sidecar.recentEvents[0].title, 'REWRT_1')

    // 3. Truncation to smaller file -> forces full rebuild!
    const tiny = makeEventLine({ seq: 1, ts: baseTs + 99_000, threadId, title: 'TRUNC_ONLY' })
    fs.writeFileSync(eventsPath, tiny, 'utf8')
    const r4 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(r4.rebuilt, true, 'file truncation must force full rebuild')
    assert.equal(r4.sidecar.totalEvents, 1)
    assert.equal(r4.sidecar.recentEvents[0].title, 'TRUNC_ONLY')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('corrupt or tampered sidecar events/index.json auto-rebuilds without modifying events.jsonl', () => {
  const baseDir = makeTempDir('v173-corrupt-')
  const threadId = 'th_corrupt'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const sidecarPath = getThreadSidecarIndexPath(threadDir)
  const baseTs = Date.now() - 10_000

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    const rawLog = [1, 2, 3]
      .map((i) => makeEventLine({ seq: i, ts: baseTs + i * 1000, threadId, title: `CLEAN_${i}` }))
      .join('')
    fs.writeFileSync(eventsPath, rawLog, 'utf8')

    const initial = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(initial.sidecar.totalEvents, 3)

    // Corrupt JSON
    fs.writeFileSync(sidecarPath, '{corrupt json!!!', 'utf8')
    assert.equal(loadThreadSidecarIndex(threadDir), null)
    const rec1 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(rec1.ok, true)
    assert.equal(rec1.rebuilt, true)
    assert.equal(rec1.rebuiltFromCorrupt, true)
    assert.equal(rec1.sidecar.totalEvents, 3)
    assert.equal(fs.readFileSync(eventsPath, 'utf8'), rawLog)

    // Tampered unexpected top-level field
    const obj1 = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    obj1.evilTop = true
    fs.writeFileSync(sidecarPath, JSON.stringify(obj1), 'utf8')
    const rec2 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(rec2.rebuilt, true)
    assert.equal(rec2.rebuiltFromCorrupt, true)

    // Tampered out-of-range sparse byteOffset
    const obj2 = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    obj2.sparseOffsets[0].byteOffset = 999_999_999
    fs.writeFileSync(sidecarPath, JSON.stringify(obj2), 'utf8')
    const rec3 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(rec3.rebuilt, true)
    assert.equal(rec3.rebuiltFromCorrupt, true)
    assert.equal(rec3.sidecar.sparseOffsets[0].byteOffset, 0)

    // Tampered recentEvents entry with extra field
    const obj3 = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    obj3.recentEvents[0].extraEvil = 1
    fs.writeFileSync(sidecarPath, JSON.stringify(obj3), 'utf8')
    const rec4 = refreshThreadSidecarIndex(threadDir, { threadId })
    assert.equal(rec4.rebuilt, true)
    assert.equal(rec4.rebuiltFromCorrupt, true)
    assert.equal(Object.prototype.hasOwnProperty.call(rec4.sidecar.recentEvents[0], 'extraEvil'), false)
    assert.equal(fs.readFileSync(eventsPath, 'utf8'), rawLog, 'events.jsonl must NEVER be modified')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('persist: false (--no-persist) writes NEITHER sidecar NOR .event-index.json', async () => {
  const baseDir = makeTempDir('v173-nopersist-')
  const threadId = 'th_nopersist'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    fs.writeFileSync(eventsPath, makeEventLine({ seq: 1, ts: Date.now(), threadId, title: 'NO_PERSIST' }), 'utf8')

    const syncRes = queryCrossThreadEvents({ threadsBaseDir: baseDir, persist: false })
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.totalMatched, 1)
    assert.equal(fs.existsSync(getCrossThreadEventIndexPath(baseDir)), false)
    assert.equal(fs.existsSync(getThreadSidecarIndexPath(threadDir)), false)
    assert.equal(fs.existsSync(path.join(threadDir, 'events')), false)

    const asyncRes = await refreshCrossThreadEventIndexAsync({ threadsBaseDir: baseDir, persist: false })
    assert.equal(asyncRes.ok, true)
    assert.equal(asyncRes.persisted, false)
    assert.equal(fs.existsSync(getCrossThreadEventIndexPath(baseDir)), false)
    assert.equal(fs.existsSync(getThreadSidecarIndexPath(threadDir)), false)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('read-only dir fail-open and symlink rejection', () => {
  const baseDir = makeTempDir('v173-safety-')
  const outsideDir = makeTempDir('v173-outside-')
  const threadId = 'th_ro'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    fs.writeFileSync(eventsPath, makeEventLine({ seq: 1, ts: Date.now(), threadId, title: 'RO_OK' }), 'utf8')

    // Read-only threadDir & baseDir fail-open
    fs.chmodSync(threadDir, 0o500)
    fs.chmodSync(baseDir, 0o500)
    const roRes = queryCrossThreadEvents({ threadsBaseDir: baseDir, persist: true })
    assert.equal(roRes.ok, true)
    assert.equal(roRes.totalMatched, 1)
    fs.chmodSync(baseDir, 0o700)
    fs.chmodSync(threadDir, 0o700)

    // Symlink target file for sidecar `events/index.json` must NOT be overwritten
    const symThread = path.join(baseDir, 'th_sym_sidecar')
    const symEventsDir = path.join(symThread, 'events')
    const outsideTarget = path.join(outsideDir, 'precious.json')
    fs.mkdirSync(symEventsDir, { recursive: true })
    fs.writeFileSync(path.join(symThread, 'events.jsonl'), makeEventLine({ seq: 1, ts: Date.now(), threadId: 'th_sym_sidecar', title: 'SYM_SIDE' }), 'utf8')
    fs.writeFileSync(outsideTarget, 'DO_NOT_TOUCH', 'utf8')
    fs.symlinkSync(outsideTarget, path.join(symEventsDir, 'index.json'))

    const symSideRes = refreshThreadSidecarIndex(symThread, { threadId: 'th_sym_sidecar', persist: true })
    assert.equal(symSideRes.ok, true)
    assert.equal(symSideRes.persisted, false, 'must refuse to write through symlink index.json')
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'DO_NOT_TOUCH')

    // Symlink `events/` dir must NOT be traversed or written through
    const symDirThread = path.join(baseDir, 'th_sym_dir')
    fs.mkdirSync(symDirThread, { recursive: true })
    fs.writeFileSync(path.join(symDirThread, 'events.jsonl'), makeEventLine({ seq: 1, ts: Date.now(), threadId: 'th_sym_dir', title: 'SYM_DIR' }), 'utf8')
    fs.symlinkSync(outsideDir, path.join(symDirThread, 'events'))
    const symDirRes = refreshThreadSidecarIndex(symDirThread, { threadId: 'th_sym_dir', persist: true })
    assert.equal(symDirRes.persisted, false)
    assert.equal(fs.existsSync(path.join(outsideDir, 'index.json')), false)

    // Symlink `threadDir` rejected outright
    const symThreadLink = path.join(baseDir, 'th_link_dir')
    fs.symlinkSync(threadDir, symThreadLink)
    const linkRes = refreshThreadSidecarIndex(symThreadLink)
    assert.equal(linkRes.ok, false)
  } finally {
    try {
      fs.chmodSync(baseDir, 0o700)
      fs.chmodSync(threadDir, 0o700)
    } catch {
      // ignore
    }
    fs.rmSync(baseDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('lookupThreadSparseOffset binary-search accuracy and non-monotonic fallback', () => {
  const baseDir = makeTempDir('v173-sparse-')
  const threadId = 'th_sparse'
  const threadDir = path.join(baseDir, threadId)
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const baseTs = 1_700_000_000_000

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    const lines = Array.from({ length: 100 }, (_, i) =>
      makeEventLine({ seq: i + 1, ts: baseTs + (i + 1) * 1000, threadId, title: `S_${i + 1}` })
    ).join('')
    fs.writeFileSync(eventsPath, lines, 'utf8')

    const res = refreshThreadSidecarIndex(threadDir, { threadId, sparseStride: 10 })
    assert.equal(res.ok, true)

    // Exact seq hits at stride boundaries: 1, 11, 21, ..., 91, 100
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 1 }).seq, 1)
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 11 }).seq, 11)
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 100 }).seq, 100)

    // Between-stride floor hits
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 15 }).seq, 11)
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 50 }).seq, 41)
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 99 }).seq, 91)

    // Beyond last & before first
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 9999 }).seq, 100)
    assert.equal(lookupThreadSparseOffset(threadDir, { seq: 0 }).seq, 1)

    // Timestamp lookup
    assert.equal(lookupThreadSparseOffset(threadDir, { ts: baseTs + 25_000 }).seq, 21)

    // Byte range read matches parsed record verbatim
    const anchor = lookupThreadSparseOffset(res.sidecar, { seq: 45 })
    assert.equal(readExactLine(eventsPath, anchor).seq, 41)

    // Non-monotonic fallback
    const nonMono = {
      sparseOffsets: [
        { seq: 10, ts: 100, byteOffset: 0, lineLen: 10, type: 'a' },
        { seq: 5, ts: 50, byteOffset: 10, lineLen: 10, type: 'a' },
        { seq: 20, ts: 200, byteOffset: 20, lineLen: 10, type: 'a' }
      ]
    }
    assert.equal(lookupThreadSparseOffset(nonMono, { seq: 12 }).seq, 10)
    assert.equal(lookupThreadSparseOffset(nonMono, { seq: 7 }).seq, 5)
    assert.equal(lookupThreadSparseOffset({ sparseOffsets: [] }, { seq: 1 }), null)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('refreshThreadSidecarIndexAsync executes zero synchronous fs calls and supports segmented manifests', async () => {
  const baseDir = makeTempDir('v173-async-seg-')
  const legacyDir = path.join(baseDir, 'th_async_legacy')
  const segDir = path.join(baseDir, 'th_seg')
  const segEventsDir = path.join(segDir, 'events')
  const baseTs = Date.now() - 20_000

  try {
    // 1. Async zero-sync-fs check (cold + incremental)
    fs.mkdirSync(legacyDir, { recursive: true })
    const logPath = path.join(legacyDir, 'events.jsonl')
    fs.writeFileSync(logPath, makeEventLine({ seq: 1, ts: baseTs, threadId: 'th_async_legacy', title: 'ASYNC_1' }), 'utf8')

    const orig = {
      openSync: fs.openSync,
      readSync: fs.readSync,
      readFileSync: fs.readFileSync,
      readdirSync: fs.readdirSync,
      lstatSync: fs.lstatSync
    }
    let syncCount = 0
    for (const key of Object.keys(orig)) {
      fs[key] = (...args) => {
        syncCount += 1
        return orig[key].apply(fs, args)
      }
    }
    try {
      const r1 = await refreshThreadSidecarIndexAsync(legacyDir, { threadId: 'th_async_legacy' })
      assert.equal(r1.ok, true)
      assert.equal(r1.sidecar.totalEvents, 1)
      assert.equal(syncCount, 0)

      fs.appendFileSync(logPath, makeEventLine({ seq: 2, ts: baseTs + 1000, threadId: 'th_async_legacy', title: 'ASYNC_2' }), 'utf8')
      const r2 = await refreshThreadSidecarIndexAsync(legacyDir, { threadId: 'th_async_legacy' })
      assert.equal(r2.incremental, true)
      assert.equal(r2.sidecar.totalEvents, 2)
      assert.equal(syncCount, 0)
    } finally {
      Object.assign(fs, orig)
    }

    // 2. Duck-typed segmented layout (`events/manifest.json` + cold `.gz` + active `.jsonl`)
    fs.mkdirSync(segEventsDir, { recursive: true })
    const seg1Raw = [
      makeEventLine({ seq: 1, ts: baseTs, threadId: 'th_seg', title: 'SEG1_COLD_1' }),
      makeEventLine({ seq: 2, ts: baseTs + 1000, threadId: 'th_seg', type: 'step.failed', title: 'SEG1_COLD_2', error: 'err' })
    ].join('')
    const seg2Raw = makeEventLine({ seq: 3, ts: baseTs + 2000, threadId: 'th_seg', title: 'SEG2_HOT_3' })
    fs.writeFileSync(path.join(segEventsDir, 'seg-000001.jsonl.gz'), zlib.gzipSync(Buffer.from(seg1Raw, 'utf8')), { mode: 0o600 })
    fs.writeFileSync(path.join(segEventsDir, 'seg-000002.jsonl'), seg2Raw, { mode: 0o600 })
    fs.writeFileSync(
      path.join(segEventsDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        threadId: 'th_seg',
        maxSegmentBytes: 524288,
        sparseStride: 32,
        segments: [
          { id: 'seg-000001', file: 'seg-000001.jsonl', seqStart: 1, seqEnd: 2, sealed: true, compressed: true },
          { id: 'seg-000002', file: 'seg-000002.jsonl', seqStart: 3, seqEnd: 3, sealed: false, compressed: false }
        ]
      }),
      { mode: 0o600 }
    )

    const segRes = refreshThreadSidecarIndex(segDir, { threadId: 'th_seg' })
    assert.equal(segRes.ok, true)
    assert.equal(segRes.sourceMode, 'segmented')
    assert.equal(segRes.sidecar.lastIndexedSeg, 'seg-000002')
    assert.equal(segRes.sidecar.totalEvents, 3)
    assert.equal(segRes.sidecar.typeCounts['step.failed'], 1)
    assert.ok(segRes.sidecar.recentEvents.some((e) => e.title === 'SEG1_COLD_1'))
    assert.ok(segRes.sidecar.recentEvents.some((e) => e.title === 'SEG2_HOT_3'))

    const crossRes = queryCrossThreadEvents({ threadsBaseDir: baseDir, threadId: 'th_seg' })
    assert.equal(crossRes.totalMatched, 3)
    assert.equal(crossRes.stats.failedSteps, 1)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})
