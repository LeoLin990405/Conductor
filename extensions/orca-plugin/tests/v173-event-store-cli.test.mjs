import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { ONE_MIB, runCli } from '../scripts/event-store-3fs.mjs'

function makeStream() {
  let buf = ''
  return {
    write(chunk) {
      buf += String(chunk)
    },
    text() {
      return buf
    }
  }
}

function makeTempThreadsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'v173-cli-test-'))
}

function writeFile(targetPath, content, mtimeMs = null) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  fs.writeFileSync(targetPath, content, 'utf8')
  if (mtimeMs !== null) {
    const sec = mtimeMs / 1000
    fs.utimesSync(targetPath, sec, sec)
  }
}

function makeMockDeps(overrides = {}) {
  const indexFile = (baseDir) => path.join(baseDir, '.event-index.json')
  const sidecarFile = (threadDir) => path.join(threadDir, 'events', 'index.json')
  const manifestFile = (threadDir) => path.join(threadDir, 'events', 'manifest.json')

  return {
    hasSegmentedEvents(threadDir) {
      return fs.existsSync(manifestFile(threadDir))
    },
    loadManifest(threadDir) {
      const p = manifestFile(threadDir)
      if (!fs.existsSync(p)) return null
      return JSON.parse(fs.readFileSync(p, 'utf8'))
    },
    verifyManifestIntegrity(threadDir) {
      return { ok: true, checked: 1, mismatches: [], missing: [], corrupt: [], threadDir }
    },
    archiveColdSegments(threadDir, options) {
      return { archived: [], skipped: [], errors: [], threadDir, options }
    },
    migrateLegacyEventsFile(threadDir, threadId, options) {
      const manifestPath = manifestFile(threadDir)
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({ version: 1, threadId, segments: [{ id: 'seg-0001', sealed: true, tsMax: 1000 }], options }),
        'utf8'
      )
      return { ok: true, threadId, segmentsCreated: 1 }
    },
    getCrossThreadEventIndexPath: indexFile,
    getThreadSidecarIndexPath: sidecarFile,
    loadThreadSidecarIndex(threadDir) {
      const p = sidecarFile(threadDir)
      if (!fs.existsSync(p)) return null
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8'))
      } catch {
        return null
      }
    },
    async refreshCrossThreadEventIndexAsync({ threadsBaseDir, persist = true }) {
      const idxPath = indexFile(threadsBaseDir)
      const exists = fs.existsSync(idxPath)
      const entries = fs
        .readdirSync(threadsBaseDir, { withFileTypes: true })
        .filter((d) => !d.name.startsWith('.') && d.isDirectory())
      const rebuilt = exists ? 0 : entries.length
      if (persist && !exists) {
        fs.writeFileSync(idxPath, JSON.stringify({ version: 2, threads: {} }), 'utf8')
      }
      return {
        ok: true,
        indexPath: idxPath,
        threadsScanned: entries.length,
        threadsRebuilt: rebuilt,
        prunedThreads: 0,
        persisted: Boolean(persist && !exists),
        rebuiltFromCorrupt: false
      }
    },
    ...overrides
  }
}

describe('event-store-3fs CLI (v173)', () => {
  it('prints help and exits 0 with --help', async () => {
    const stdout = makeStream()
    const stderr = makeStream()
    const code = await runCli(['--help'], { stdout, stderr, deps: makeMockDeps() })
    assert.equal(code, 0)
    assert.match(stdout.text(), /audit/)
    assert.match(stdout.text(), /verify/)
    assert.match(stdout.text(), /migrate/)
    assert.match(stdout.text(), /archive/)
    assert.match(stdout.text(), /refresh/)
    assert.match(stdout.text(), /bench/)
    assert.equal(stderr.text(), '')
  })

  it('rejects unknown subcommands and invalid flags with exit code 2', async () => {
    const deps = makeMockDeps()
    for (const badArgs of [
      [],
      ['bogus'],
      ['audit', '--apply'],
      ['audit', '--unknown-flag'],
      ['migrate', '--max-segment-bytes', '0'],
      ['migrate', '--sparse-stride', 'abc'],
      ['migrate', '--thread', '../escape'],
      ['archive', '--older-than-days', '-5'],
      ['bench', '--dir']
    ]) {
      const stdout = makeStream()
      const stderr = makeStream()
      const code = await runCli(badArgs, { stdout, stderr, deps })
      assert.equal(code, 2, `Expected exit 2 for ${JSON.stringify(badArgs)}, got ${code}`)
      assert.match(stderr.text(), /Error:/)
    }
  })

  it('audit flags >1 MiB blind-spot, stale .event-index.json, stray scratch events.jsonl, and skips symlinks', async () => {
    const dir = makeTempThreadsDir()
    try {
      const now = 1_700_000_000_000
      const oldTime = now - 60_000
      const newTime = now - 5_000

      // Legacy >1 MiB blind-spot thread
      writeFile(path.join(dir, 't_big', 'events.jsonl'), 'x'.repeat(ONE_MIB + 1024), newTime)

      // Segmented thread with fresh sidecar + stray nested scratch events.jsonl
      writeFile(
        path.join(dir, 't_seg', 'events', 'manifest.json'),
        JSON.stringify({ version: 1, segments: [{ id: 'seg-1' }] }),
        oldTime
      )
      writeFile(path.join(dir, 't_seg', 'events', 'index.json'), JSON.stringify({ version: 1 }), newTime)
      writeFile(path.join(dir, 't_seg', 'scratch', 'nested', 'events.jsonl'), '{"type":"stray"}\n', oldTime)

      // Hidden directory (must be skipped)
      writeFile(path.join(dir, '.hidden', 'events.jsonl'), '{"type":"skip"}\n', newTime)

      // Symlink thread directory (must be skipped)
      const externalDir = makeTempThreadsDir()
      try {
        writeFile(path.join(externalDir, 'events.jsonl'), '{"type":"ext"}\n', newTime)
        fs.symlinkSync(externalDir, path.join(dir, 't_link'))

        // Stale cross-thread index (older than t_big)
        writeFile(path.join(dir, '.event-index.json'), JSON.stringify({ version: 2 }), oldTime)

        const stdout = makeStream()
        const stderr = makeStream()
        const code = await runCli(['audit', '--dir', dir, '--json'], {
          stdout,
          stderr,
          deps: makeMockDeps(),
          now: () => now
        })

        assert.equal(code, 0)
        assert.equal(stderr.text(), '')
        const report = JSON.parse(stdout.text())
        assert.equal(report.ok, true)
        assert.equal(report.threadCount, 2)
        assert.equal(report.segmentedCount, 1)
        assert.equal(report.legacyCount, 1)
        assert.equal(report.blindSpotThreads.length, 1)
        assert.equal(report.blindSpotThreads[0].threadId, 't_big')
        assert.equal(report.crossThreadIndex.stale, true)
        assert.equal(report.crossThreadIndex.staleReason, 'older_than_source')
        assert.deepEqual(report.crossThreadIndex.staleThreads, ['t_big'])
        assert.equal(report.strayScratchEvents.length, 1)
        assert.equal(report.strayScratchEvents[0].threadId, 't_seg')
        assert.equal(report.strayScratchEvents[0].relativePath, 'scratch/nested/events.jsonl')
        assert.equal(report.skippedSymlinks.length, 1)
        assert.equal(report.skippedSymlinks[0].name, 't_link')
        assert.equal(report.sidecars.freshCount, 1)
        assert.equal(report.sidecars.missingCount, 1)
      } finally {
        fs.rmSync(externalDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verify returns non-zero when any manifest integrity check fails', async () => {
    const dir = makeTempThreadsDir()
    try {
      writeFile(path.join(dir, 't_ok', 'events', 'manifest.json'), '{"segments":[]}')
      writeFile(path.join(dir, 't_bad', 'events', 'manifest.json'), '{"segments":[]}')
      writeFile(path.join(dir, 't_legacy', 'events.jsonl'), '{"type":"x"}\n')

      const deps = makeMockDeps({
        verifyManifestIntegrity(threadDir) {
          if (path.basename(threadDir) === 't_bad') {
            return {
              ok: false,
              checked: 1,
              mismatches: [{ id: 'seg-0001', reason: 'sha256 mismatch' }],
              missing: [],
              corrupt: []
            }
          }
          return { ok: true, checked: 1, mismatches: [], missing: [], corrupt: [] }
        }
      })

      const stdout = makeStream()
      const stderr = makeStream()
      const code = await runCli(['verify', '--dir', dir, '--json'], { stdout, stderr, deps })
      assert.equal(code, 1)
      const res = JSON.parse(stdout.text())
      assert.equal(res.ok, false)
      assert.equal(res.verifiedCount, 1)
      assert.equal(res.failedCount, 1)
      assert.equal(res.skippedLegacyCount, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrate is dry-run by default and non-destructive with --apply', async () => {
    const dir = makeTempThreadsDir()
    try {
      const legacyPath = path.join(dir, 't_one', 'events.jsonl')
      const legacyContent = '{"seq":1,"type":"turn.started"}\n'
      writeFile(legacyPath, legacyContent)

      let migrateCalls = 0
      const baseDeps = makeMockDeps()
      const deps = makeMockDeps({
        migrateLegacyEventsFile(threadDir, threadId, options) {
          migrateCalls += 1
          return baseDeps.migrateLegacyEventsFile(threadDir, threadId, options)
        }
      })

      // Dry-run
      const outDry = makeStream()
      const dryCode = await runCli(
        ['migrate', '--dir', dir, '--thread', 't_one', '--max-segment-bytes', '4096', '--sparse-stride', '16', '--json'],
        { stdout: outDry, stderr: makeStream(), deps }
      )
      assert.equal(dryCode, 0)
      assert.equal(migrateCalls, 0)
      const dryJson = JSON.parse(outDry.text())
      assert.equal(dryJson.mode, 'dry-run')
      assert.equal(dryJson.plannedCount, 1)
      assert.equal(fs.existsSync(path.join(dir, 't_one', 'events', 'manifest.json')), false)

      // Apply
      const outApply = makeStream()
      const applyCode = await runCli(
        ['migrate', '--dir', dir, '--thread', 't_one', '--max-segment-bytes', '4096', '--sparse-stride', '16', '--apply', '--json'],
        { stdout: outApply, stderr: makeStream(), deps }
      )
      assert.equal(applyCode, 0)
      assert.equal(migrateCalls, 1)
      const applyJson = JSON.parse(outApply.text())
      assert.equal(applyJson.mode, 'apply')
      assert.equal(applyJson.migratedCount, 1)
      assert.equal(applyJson.items[0].legacyPreserved, true)
      // Legacy events.jsonl MUST still exist unchanged
      assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyContent)
      assert.equal(fs.existsSync(path.join(dir, 't_one', 'events', 'manifest.json')), true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('archive is dry-run by default and calls archiveColdSegments with --apply', async () => {
    const dir = makeTempThreadsDir()
    try {
      const now = 1_700_000_000_000
      const oldTs = now - 40 * 86_400_000
      const recentTs = now - 2 * 86_400_000

      writeFile(
        path.join(dir, 't_cold', 'events', 'manifest.json'),
        JSON.stringify({
          version: 1,
          segments: [
            { id: 'seg-0001', sealed: true, compressed: false, tsMax: oldTs },
            { id: 'seg-0002', sealed: true, compressed: false, tsMax: recentTs }
          ]
        })
      )

      let archiveCalls = 0
      let capturedOptions = null
      const deps = makeMockDeps({
        archiveColdSegments(threadDir, options) {
          archiveCalls += 1
          capturedOptions = options
          return { archived: [{ id: 'seg-0001' }], skipped: [{ id: 'seg-0002' }], errors: [] }
        }
      })

      const outDry = makeStream()
      const dryCode = await runCli(['archive', '--dir', dir, '--older-than-days', '30', '--json'], {
        stdout: outDry,
        stderr: makeStream(),
        deps,
        now: () => now
      })
      assert.equal(dryCode, 0)
      assert.equal(archiveCalls, 0)
      const dryJson = JSON.parse(outDry.text())
      assert.equal(dryJson.mode, 'dry-run')
      assert.equal(dryJson.plannedThreads, 1)
      assert.equal(dryJson.plannedSegments, 1)

      const outApply = makeStream()
      const applyCode = await runCli(['archive', '--dir', dir, '--older-than-days', '30', '--apply', '--json'], {
        stdout: outApply,
        stderr: makeStream(),
        deps,
        now: () => now
      })
      assert.equal(applyCode, 0)
      assert.equal(archiveCalls, 1)
      assert.equal(capturedOptions.olderThanMs, 30 * 86_400_000)
      const applyJson = JSON.parse(outApply.text())
      assert.equal(applyJson.mode, 'apply')
      assert.equal(applyJson.archivedThreads, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refresh calls refreshCrossThreadEventIndexAsync and reports stats', async () => {
    const dir = makeTempThreadsDir()
    try {
      writeFile(path.join(dir, 't_a', 'events.jsonl'), '{"seq":1,"type":"x"}\n')
      const stdout = makeStream()
      const code = await runCli(['refresh', '--dir', dir, '--json'], {
        stdout,
        stderr: makeStream(),
        deps: makeMockDeps()
      })
      assert.equal(code, 0)
      const json = JSON.parse(stdout.text())
      assert.equal(json.ok, true)
      assert.equal(json.threadsScanned, 1)
      assert.equal(json.threadsRebuilt, 1)
      assert.equal(json.persisted, true)
      assert.equal(fs.existsSync(path.join(dir, '.event-index.json')), true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bench runs cold vs incremental refresh on a temp copy without mutating --dir', async () => {
    const dir = makeTempThreadsDir()
    try {
      writeFile(path.join(dir, 't_bench', 'events.jsonl'), '{"seq":1,"type":"turn.started"}\n')
      const seenBaseDirs = []
      const baseDeps = makeMockDeps()
      const deps = makeMockDeps({
        async refreshCrossThreadEventIndexAsync(args) {
          seenBaseDirs.push(args.threadsBaseDir)
          return baseDeps.refreshCrossThreadEventIndexAsync(args)
        }
      })

      const stdout = makeStream()
      const code = await runCli(['bench', '--dir', dir, '--json'], {
        stdout,
        stderr: makeStream(),
        deps
      })
      assert.equal(code, 0)
      const json = JSON.parse(stdout.text())
      assert.equal(json.ok, true)
      assert.equal(json.copiedThreads, 1)
      assert.equal(json.tempDirCleaned, true)
      assert.equal(json.cold.threadsRebuilt, 1)
      assert.equal(json.incremental.threadsRebuilt, 0)
      // Must NOT mutate source --dir
      assert.equal(fs.existsSync(path.join(dir, '.event-index.json')), false)
      assert.equal(seenBaseDirs.length, 2)
      assert.notEqual(seenBaseDirs[0], dir)
      assert.equal(seenBaseDirs[0], seenBaseDirs[1])
      // Temp dir must be cleaned up on exit
      assert.equal(fs.existsSync(seenBaseDirs[0]), false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('works end-to-end with real sibling modules via dynamic import() on a temp dir', async () => {
    const dir = makeTempThreadsDir()
    try {
      const legacyPath = path.join(dir, 't_real', 'events.jsonl')
      const lines = [
        JSON.stringify({ seq: 1, ts: 1_700_000_001_000, threadId: 't_real', type: 'turn.started' }),
        JSON.stringify({ seq: 2, ts: 1_700_000_002_000, threadId: 't_real', type: 'turn.completed' })
      ]
      writeFile(legacyPath, `${lines.join('\n')}\n`)

      // migrate --apply with real event-segment-store.mjs
      const outMigrate = makeStream()
      const errMigrate = makeStream()
      const migrateCode = await runCli(['migrate', '--dir', dir, '--apply', '--json'], {
        stdout: outMigrate,
        stderr: errMigrate
      })
      assert.equal(migrateCode, 0, errMigrate.text())
      assert.equal(JSON.parse(outMigrate.text()).migratedCount, 1)
      assert.equal(fs.existsSync(legacyPath), true)

      // verify with real event-segment-store.mjs
      const outVerify = makeStream()
      const errVerify = makeStream()
      const verifyCode = await runCli(['verify', '--dir', dir, '--json'], {
        stdout: outVerify,
        stderr: errVerify
      })
      assert.equal(verifyCode, 0, errVerify.text())
      assert.equal(JSON.parse(outVerify.text()).verifiedCount, 1)

      // audit + refresh + bench with real sibling modules
      const outRefresh = makeStream()
      const errRefresh = makeStream()
      assert.equal(await runCli(['refresh', '--dir', dir, '--json'], { stdout: outRefresh, stderr: errRefresh }), 0, errRefresh.text())
      const outAudit = makeStream()
      const errAudit = makeStream()
      assert.equal(await runCli(['audit', '--dir', dir, '--json'], { stdout: outAudit, stderr: errAudit }), 0, errAudit.text())
      assert.equal(JSON.parse(outAudit.text()).segmentedCount, 1)
      const outBench = makeStream()
      const errBench = makeStream()
      assert.equal(await runCli(['bench', '--dir', dir, '--json'], { stdout: outBench, stderr: errBench }), 0, errBench.text())
      assert.equal(JSON.parse(outBench.text()).ok, true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
