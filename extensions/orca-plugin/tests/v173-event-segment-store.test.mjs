import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_MAX_SEGMENT_BYTES,
  DEFAULT_SPARSE_STRIDE,
  EVENTS_SUBDIR,
  MANIFEST_FILENAME,
  SEGMENT_MANIFEST_VERSION,
  appendSegmentedEvent,
  archiveColdSegments,
  getManifestPath,
  getThreadEventsDir,
  hasSegmentedEvents,
  loadManifest,
  migrateLegacyEventsFile,
  querySegmentedEvents,
  readSegmentRange,
  readSparseIndex,
  recoverManifest,
  saveManifest,
  sealSegment,
  verifyManifestIntegrity
} from '../worker/orchestrator/event-segment-store.mjs'

function makeTempDir(prefix = 'cond-v173-seg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function assertMode0600(filePath) {
  if (process.platform === 'win32') return
  const mode = fs.statSync(filePath).mode & 0o777
  assert.equal(mode, 0o600, `expected 0o600 for ${filePath}, got 0o${mode.toString(8)}`)
}

test('v17.3 exports and default constants match shared 3FS layout contract', () => {
  assert.equal(SEGMENT_MANIFEST_VERSION, 1)
  assert.equal(DEFAULT_MAX_SEGMENT_BYTES, 524288)
  assert.equal(DEFAULT_SPARSE_STRIDE, 32)
  assert.equal(EVENTS_SUBDIR, 'events')
  assert.equal(MANIFEST_FILENAME, 'manifest.json')

  const threadDir = makeTempDir()
  try {
    assert.equal(getThreadEventsDir(threadDir), path.join(threadDir, 'events'))
    assert.equal(getManifestPath(threadDir), path.join(threadDir, 'events', 'manifest.json'))
    assert.equal(hasSegmentedEvents(threadDir), false)
    assert.equal(loadManifest(threadDir), null)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 multi-segment rotation, 0o600 permissions, sha256 seal, and sparse index sampling', () => {
  const threadDir = makeTempDir()
  const baseTs = 1_700_000_000_000
  try {
    const payload = 'x'.repeat(120)
    const results = []
    for (let i = 1; i <= 40; i += 1) {
      results.push(
        appendSegmentedEvent(
          threadDir,
          'thread-rot',
          {
            seq: i,
            ts: baseTs + i * 1000,
            type: i % 3 === 0 ? 'worker.done' : 'step.log',
            payload
          },
          { maxSegmentBytes: 1800, sparseStride: 4 }
        )
      )
    }

    assert.equal(hasSegmentedEvents(threadDir), true)
    assert.ok(results.some((r) => r.rotated), 'expected at least one segment rotation')

    const manifest = loadManifest(threadDir)
    assert.equal(manifest.version, 1)
    assert.equal(manifest.threadId, 'thread-rot')
    assert.equal(manifest.maxSegmentBytes, 1800)
    assert.equal(manifest.sparseStride, 4)
    assert.ok(manifest.segments.length >= 4, `expected >= 4 segments, got ${manifest.segments.length}`)

    // All segments except possibly the last must be sealed with valid 64-hex sha256
    const eventsDir = getThreadEventsDir(threadDir)
    for (let i = 0; i < manifest.segments.length - 1; i += 1) {
      const seg = manifest.segments[i]
      assert.equal(seg.sealed, true)
      assert.equal(seg.compressed, false)
      assert.match(seg.file, /^seg-\d{6}\.jsonl$/)
      assert.match(seg.sha256, /^[0-9a-f]{64}$/)
      assert.equal(sha256File(path.join(eventsDir, seg.file)), seg.sha256)
      assertMode0600(path.join(eventsDir, seg.file))

      const sparse = readSparseIndex(threadDir, seg.id)
      assert.ok(Array.isArray(sparse) && sparse.length >= 2)
      assert.equal(sparse[0].seq, seg.seqStart, 'first event must be in sparse index')
      assert.equal(sparse[sparse.length - 1].seq, seg.seqEnd, 'last event must be in sparse index')
      assertMode0600(path.join(eventsDir, `sparse-${String(seg.id).padStart(6, '0')}.json`))
    }
    assertMode0600(getManifestPath(threadDir))

    // Seal final active segment; verify idempotency and new segment creation on next append
    const last = manifest.segments[manifest.segments.length - 1]
    const sealed = sealSegment(threadDir, last.id)
    assert.equal(sealed.sealed, true)
    assert.match(sealed.sha256, /^[0-9a-f]{64}$/)
    const sealedAgain = sealSegment(threadDir, `seg-${String(last.id).padStart(6, '0')}.jsonl`)
    assert.equal(sealedAgain.sha256, sealed.sha256)

    const next = appendSegmentedEvent(threadDir, 'thread-rot', { seq: 41, ts: baseTs + 41_000, type: 'after.seal' })
    assert.equal(next.segmentId, last.id + 1)

    const check = verifyManifestIntegrity(threadDir)
    assert.equal(check.ok, true, JSON.stringify(check))
    assert.equal(check.checked, manifest.segments.length + 1)
    assert.equal(check.mismatches.length, 0)
    assert.equal(check.missing.length, 0)
    assert.equal(check.corrupt.length, 0)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 sparse binary-search range reads and manifest pruning minimize I/O', () => {
  const threadDir = makeTempDir()
  const baseTs = 1_700_100_000_000
  try {
    // Build 3 sealed segments with distinct seq/ts/type ranges
    for (let i = 1; i <= 300; i += 1) {
      const type = i <= 100 ? 'phase.alpha' : i <= 200 ? 'phase.beta' : 'phase.gamma'
      appendSegmentedEvent(
        threadDir,
        'thread-query',
        { seq: i, ts: baseTs + i * 1000, type, msg: `event-${i}-${'z'.repeat(80)}` },
        { maxSegmentBytes: 15000, sparseStride: 8 }
      )
    }
    const m0 = loadManifest(threadDir)
    const lastSeg = m0.segments[m0.segments.length - 1]
    if (!lastSeg.sealed) sealSegment(threadDir, lastSeg.id)

    const manifest = loadManifest(threadDir)
    assert.ok(manifest.segments.length >= 2)

    // Direct readSegmentRange on a single sparse entry
    const firstSeg = manifest.segments[0]
    const sparse = readSparseIndex(threadDir, firstSeg.id)
    const midEntry = sparse[Math.floor(sparse.length / 2)]
    const segPath = path.join(getThreadEventsDir(threadDir), firstSeg.file)
    const rawLine = readSegmentRange(segPath, midEntry.byteOffset, midEntry.lineLen)
    const parsed = JSON.parse(rawLine.trim())
    assert.equal(parsed.seq, midEntry.seq)
    assert.equal(parsed.type, midEntry.type)

    // Narrow seq query should prune other segments and read far fewer bytes than total
    const targetSeqStart = firstSeg.seqStart + Math.floor((firstSeg.seqEnd - firstSeg.seqStart) / 2)
    const targetSeqEnd = targetSeqStart + 3
    let seqStats = null
    const seqHits = querySegmentedEvents(threadDir, {
      sinceSeq: targetSeqStart,
      untilSeq: targetSeqEnd,
      onStats: (s) => { seqStats = s }
    })
    assert.deepEqual(seqHits.map((e) => e.seq), [targetSeqStart, targetSeqStart + 1, targetSeqStart + 2, targetSeqStart + 3])
    assert.ok(seqStats.pruned >= manifest.segments.length - 1, `expected pruning, got ${JSON.stringify(seqStats)}`)
    assert.ok(seqStats.bytesRead < firstSeg.byteSize, `expected sparse byte window < ${firstSeg.byteSize}, got ${seqStats.bytesRead}`)

    // Type filter prunes segments that do not contain phase.gamma
    let typeStats = null
    const gammaHits = querySegmentedEvents(threadDir, {
      types: ['phase.gamma'],
      limit: 5,
      onStats: (s) => { typeStats = s }
    })
    assert.equal(gammaHits.length, 5)
    assert.ok(gammaHits.every((e) => e.type === 'phase.gamma'))
    assert.ok(typeStats.pruned >= 1)

    // Timestamp window query returns exact events
    let tsStats = null
    const tsHits = querySegmentedEvents(threadDir, {
      sinceTs: baseTs + 250_000,
      untilTs: baseTs + 253_000,
      onStats: (s) => { tsStats = s }
    })
    assert.deepEqual(tsHits.map((e) => e.seq), [250, 251, 252, 253])
    assert.ok(tsStats.pruned >= 1)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 tamper detection catches modified bytes, missing segments, corrupt sparse, and path traversal', () => {
  const threadDir = makeTempDir()
  try {
    for (let i = 1; i <= 10; i += 1) {
      appendSegmentedEvent(threadDir, 'thread-tamper', { seq: i, ts: 1000 + i, type: 'ev', pad: 'a'.repeat(50) }, { maxSegmentBytes: 400, sparseStride: 2 })
    }
    const manifest = loadManifest(threadDir)
    const lastSeg = manifest.segments[manifest.segments.length - 1]
    if (!lastSeg.sealed) sealSegment(threadDir, lastSeg.id)
    const eventsDir = getThreadEventsDir(threadDir)

    assert.equal(verifyManifestIntegrity(threadDir).ok, true)

    // 1. Flip a byte in segment 1
    const seg1Path = path.join(eventsDir, manifest.segments[0].file)
    const orig = fs.readFileSync(seg1Path)
    const tampered = Buffer.from(orig)
    tampered[5] = tampered[5] === 0x61 ? 0x62 : 0x61
    fs.writeFileSync(seg1Path, tampered)
    const res1 = verifyManifestIntegrity(threadDir)
    assert.equal(res1.ok, false)
    assert.ok(res1.mismatches.some((m) => m.id === manifest.segments[0].id))
    fs.writeFileSync(seg1Path, orig)

    // 2. Delete segment 1
    fs.unlinkSync(seg1Path)
    const res2 = verifyManifestIntegrity(threadDir)
    assert.equal(res2.ok, false)
    assert.ok(res2.missing.some((m) => m.id === manifest.segments[0].id))
    fs.writeFileSync(seg1Path, orig)

    // 3. Corrupt sparse index
    const sparse1Path = path.join(eventsDir, `sparse-${String(manifest.segments[0].id).padStart(6, '0')}.json`)
    const origSparse = fs.readFileSync(sparse1Path)
    fs.writeFileSync(sparse1Path, '{not json')
    const res3 = verifyManifestIntegrity(threadDir)
    assert.equal(res3.ok, false)
    assert.ok(res3.corrupt.some((c) => c.file.startsWith('sparse-')))
    fs.writeFileSync(sparse1Path, origSparse)

    // 4. Path traversal inside manifest.json
    const badManifest = structuredClone(loadManifest(threadDir))
    badManifest.segments[0].file = '../../etc/passwd'
    fs.writeFileSync(getManifestPath(threadDir), JSON.stringify(badManifest), 'utf8')
    assert.throws(() => loadManifest(threadDir), { code: 'ERR_CORRUPT_MANIFEST' })
    const res4 = verifyManifestIntegrity(threadDir)
    assert.equal(res4.ok, false)
    assert.ok(res4.corrupt.length >= 1)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 cold .gz archiving verifies decompressed sha256 and supports pruned transparent reads', () => {
  const threadDir = makeTempDir()
  const oldTs = 1_700_000_000_000
  const dayMs = 24 * 60 * 60 * 1000
  const nowMs = oldTs + 60 * dayMs
  try {
    // Old segment 1 (60 days old)
    for (let i = 1; i <= 5; i += 1) {
      appendSegmentedEvent(threadDir, 'thread-cold', { seq: i, ts: oldTs + i * 1000, type: 'old.a', pad: 'o'.repeat(60) }, { maxSegmentBytes: 1000, sparseStride: 2 })
    }
    sealSegment(threadDir, 1)

    // Old segment 2 (50 days old)
    for (let i = 6; i <= 10; i += 1) {
      appendSegmentedEvent(threadDir, 'thread-cold', { seq: i, ts: oldTs + 10 * dayMs + i * 1000, type: 'old.b', pad: 'b'.repeat(60) }, { maxSegmentBytes: 1000, sparseStride: 2 })
    }
    sealSegment(threadDir, 2)

    // Recent active segment 3 (1 day old, unsealed)
    appendSegmentedEvent(threadDir, 'thread-cold', { seq: 11, ts: nowMs - dayMs, type: 'hot.c', pad: 'h'.repeat(60) }, { maxSegmentBytes: 1000, sparseStride: 2 })

    const arch = archiveColdSegments(threadDir, { olderThanMs: 30 * dayMs, nowMs })
    assert.equal(arch.errors.length, 0)
    assert.equal(arch.archived.length, 2)
    assert.equal(arch.skipped.length, 1)

    const eventsDir = getThreadEventsDir(threadDir)
    const manifest = loadManifest(threadDir)
    assert.equal(manifest.segments[0].compressed, true)
    assert.equal(manifest.segments[0].file, 'seg-000001.jsonl.gz')
    assert.equal(fs.existsSync(path.join(eventsDir, 'seg-000001.jsonl')), false)
    assertMode0600(path.join(eventsDir, 'seg-000001.jsonl.gz'))

    assert.equal(verifyManifestIntegrity(threadDir).ok, true)

    // Query ONLY hot.c -> zero cold segments decompressed
    let hotStats = null
    const hotHits = querySegmentedEvents(threadDir, { types: ['hot.c'], onStats: (s) => { hotStats = s } })
    assert.equal(hotHits.length, 1)
    assert.equal(hotHits[0].seq, 11)
    assert.equal(hotStats.decompressed, 0)
    assert.equal(hotStats.pruned, 2)

    // Query ONLY old.a -> transparently decompresses ONLY segment 1
    let coldStats = null
    const coldHits = querySegmentedEvents(threadDir, { types: ['old.a'], onStats: (s) => { coldStats = s } })
    assert.deepEqual(coldHits.map((e) => e.seq), [1, 2, 3, 4, 5])
    assert.equal(coldStats.decompressed, 1)

    // Corrupt cold seg-000002.jsonl.gz -> querying old.a still succeeds (pruned!) while verify detects corruption
    const gz2Path = path.join(eventsDir, 'seg-000002.jsonl.gz')
    fs.writeFileSync(gz2Path, Buffer.from('not valid gzip'))
    const stillOk = querySegmentedEvents(threadDir, { types: ['old.a'] })
    assert.equal(stillOk.length, 5)
    const badVerify = verifyManifestIntegrity(threadDir)
    assert.equal(badVerify.ok, false)
    assert.ok(badVerify.corrupt.some((c) => c.id === 2))
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 archiveColdSegments refuses to archive tampered source segment', () => {
  const threadDir = makeTempDir()
  const oldTs = 1_700_000_000_000
  try {
    appendSegmentedEvent(threadDir, 'thread-guard', { seq: 1, ts: oldTs, type: 'x' }, { maxSegmentBytes: 1000 })
    sealSegment(threadDir, 1)
    const segPath = path.join(getThreadEventsDir(threadDir), 'seg-000001.jsonl')
    fs.appendFileSync(segPath, '{"seq":2,"ts":1700000000001,"type":"tamper"}\n')

    const res = archiveColdSegments(threadDir, { olderThanMs: 0, nowMs: oldTs + 1000 })
    assert.equal(res.archived.length, 0)
    assert.equal(res.errors.length, 1)
    assert.equal(fs.existsSync(segPath), true)
    assert.equal(fs.existsSync(`${segPath}.gz`), false)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 symlink rejection across manifest, events dir, segments, range read, and migration', () => {
  const threadDir = makeTempDir()
  const decoyDir = makeTempDir('cond-v173-decoy-')
  try {
    const decoyFile = path.join(decoyDir, 'decoy.jsonl')
    fs.writeFileSync(decoyFile, '{"seq":1,"ts":100,"type":"decoy"}\n', 'utf8')

    // Symlink legacy events.jsonl
    const legacyLink = path.join(threadDir, 'events.jsonl')
    fs.symlinkSync(decoyFile, legacyLink)
    assert.throws(() => migrateLegacyEventsFile(threadDir, 'sym'), { code: 'ERR_SYMLINK' })
    fs.unlinkSync(legacyLink)

    // Symlink events/ directory
    const eventsDir = getThreadEventsDir(threadDir)
    fs.symlinkSync(decoyDir, eventsDir)
    assert.equal(hasSegmentedEvents(threadDir), false)
    assert.throws(() => loadManifest(threadDir), { code: 'ERR_SYMLINK' })
    assert.throws(() => appendSegmentedEvent(threadDir, 'sym', { seq: 1, type: 'a' }), { code: 'ERR_SYMLINK' })
    fs.unlinkSync(eventsDir)

    // Symlink manifest.json inside real events/ dir
    fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 })
    const manifestLink = getManifestPath(threadDir)
    fs.symlinkSync(decoyFile, manifestLink)
    assert.throws(() => loadManifest(threadDir), { code: 'ERR_SYMLINK' })
    const v = verifyManifestIntegrity(threadDir)
    assert.equal(v.ok, false)
    assert.ok(v.corrupt.length >= 1)
    fs.unlinkSync(manifestLink)

    // Symlink target on readSegmentRange
    const segLink = path.join(eventsDir, 'seg-000001.jsonl')
    fs.symlinkSync(decoyFile, segLink)
    assert.throws(() => readSegmentRange(segLink, 0, 10), { code: 'ERR_SYMLINK' })
    fs.unlinkSync(segLink)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
    fs.rmSync(decoyDir, { recursive: true, force: true })
  }
})

test('v17.3 corrupt manifest fails loudly and recovers forensically from .jsonl and .gz segments', () => {
  const threadDir = makeTempDir()
  const baseTs = 1_700_200_000_000
  try {
    for (let i = 1; i <= 12; i += 1) {
      appendSegmentedEvent(threadDir, 'thread-rec', { seq: i, ts: baseTs + i * 1000, type: 'rec', pad: 'r'.repeat(80) }, { maxSegmentBytes: 600, sparseStride: 2 })
    }
    const m = loadManifest(threadDir)
    const last = m.segments[m.segments.length - 1]
    if (!last.sealed) sealSegment(threadDir, last.id)

    // Archive segment 1 so recovery exercises BOTH .gz and .jsonl segments
    archiveColdSegments(threadDir, { olderThanMs: 0, nowMs: baseTs + 100_000 })
    // Re-check only seg 1 compressed if we simulate mixed state: decompress? Easier: check all compressed works too!
    assert.equal(verifyManifestIntegrity(threadDir).ok, true)

    // Append one uncompressed segment after archiving
    appendSegmentedEvent(threadDir, 'thread-rec', { seq: 13, ts: baseTs + 200_000, type: 'rec.hot' }, { maxSegmentBytes: 600, sparseStride: 2 })

    // Corrupt manifest.json
    const manifestPath = getManifestPath(threadDir)
    fs.writeFileSync(manifestPath, '{corrupt json!!!', 'utf8')
    assert.throws(() => loadManifest(threadDir), { code: 'ERR_CORRUPT_MANIFEST' })
    const failedVerify = verifyManifestIntegrity(threadDir)
    assert.equal(failedVerify.ok, false)
    assert.ok(failedVerify.corrupt.length >= 1)

    // Recover manifest
    const rec = recoverManifest(threadDir, { threadId: 'thread-rec', sparseStride: 2 })
    assert.ok(rec.backupPath && fs.existsSync(rec.backupPath))
    assertMode0600(rec.backupPath)
    assert.equal(rec.recoveredSegments, m.segments.length + 1)

    const postVerify = verifyManifestIntegrity(threadDir)
    assert.equal(postVerify.ok, true, JSON.stringify(postVerify))

    const allEvents = querySegmentedEvents(threadDir)
    assert.equal(allEvents.length, 13)
    assert.deepEqual(allEvents.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})

test('v17.3 non-destructive chunked migration of a 2.2+ MB synthetic legacy events.jsonl', () => {
  const threadDir = makeTempDir()
  const legacyPath = path.join(threadDir, 'events.jsonl')
  const baseTs = 1_700_300_000_000
  try {
    const pad = 'm'.repeat(380)
    const totalValid = 5000
    const lines = []
    for (let i = 1; i <= totalValid; i += 1) {
      if (i === 2500) {
        lines.push('{broken legacy line')
      }
      lines.push(JSON.stringify({ seq: i, ts: baseTs + i * 100, type: i % 10 === 0 ? 'task.done' : 'step.delta', payload: pad }))
    }
    const content = `${lines.join('\n')}\n`
    fs.writeFileSync(legacyPath, content, 'utf8')
    const legacyBytes = fs.statSync(legacyPath).size
    assert.ok(legacyBytes > 2 * 1024 * 1024, `expected > 2 MiB synthetic log, got ${legacyBytes}`)
    const legacyShaBefore = sha256File(legacyPath)

    const mig = migrateLegacyEventsFile(threadDir, 'thread-big', { verifyAfter: true })
    assert.equal(mig.ok, true, JSON.stringify(mig.verification))
    assert.equal(mig.legacyDeleted, false)
    assert.equal(mig.migratedEvents, totalValid)
    assert.equal(mig.skippedLines, 1)
    assert.ok(mig.segments >= 4, `expected >= 4 512 KiB segments, got ${mig.segments}`)
    assert.equal(mig.verification.ok, true)

    // Legacy events.jsonl must remain byte-for-byte untouched
    assert.equal(fs.existsSync(legacyPath), true)
    assert.equal(sha256File(legacyPath), legacyShaBefore)

    // Re-migration without overwrite must fail safely
    assert.throws(() => migrateLegacyEventsFile(threadDir, 'thread-big'), { code: 'ERR_ALREADY_MIGRATED' })

    // Oldest (seq 1) and newest (seq 5000) both queryable with zero 1 MiB blind spot
    const oldest = querySegmentedEvents(threadDir, { sinceSeq: 1, untilSeq: 3 })
    assert.deepEqual(oldest.map((e) => e.seq), [1, 2, 3])
    const newest = querySegmentedEvents(threadDir, { sinceSeq: 4998, untilSeq: 5000 })
    assert.deepEqual(newest.map((e) => e.seq), [4998, 4999, 5000])

    // Every segment & manifest has 0o600
    assertMode0600(getManifestPath(threadDir))
    const manifest = loadManifest(threadDir)
    for (const seg of manifest.segments) {
      assertMode0600(path.join(getThreadEventsDir(threadDir), seg.file))
    }

    // saveManifest round-trip keeps valid schema
    saveManifest(threadDir, manifest)
    assert.equal(verifyManifestIntegrity(threadDir).ok, true)
  } finally {
    fs.rmSync(threadDir, { recursive: true, force: true })
  }
})
