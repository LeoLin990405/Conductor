#!/usr/bin/env node
/**
 * event-store-3fs.mjs — Conductor 3FS Event Store Maintenance, Audit & Benchmark CLI (v17.3)
 *
 * Safe-by-default CLI (strictly read-only unless `--apply` is explicitly passed for `migrate`/`archive`):
 *   audit   [--dir <threadsDir>] [--json]
 *   verify  [--dir <threadsDir>] [--json]
 *   migrate [--dir <threadsDir>] [--thread <id>] [--max-segment-bytes <n>] [--sparse-stride <n>] [--apply] [--json]
 *   archive [--dir <threadsDir>] [--older-than-days <n>] [--apply] [--json]
 *   refresh [--dir <threadsDir>] [--json]
 *   bench   [--dir <threadsDir>] [--json]
 *
 * Exports `runCli(argv, io)` with optional injectable `io.deps` for isolated testing.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

export const ONE_MIB = 1024 * 1024
export const DEFAULT_THREADS_DIR = path.join(os.homedir(), '.conductor', 'threads')
export const DEFAULT_ARCHIVE_OLDER_THAN_DAYS = 30
export const MAX_SCRATCH_WALK_DEPTH = 16

const USAGE_TEXT = [
  'Conductor 3FS Event Store Maintenance CLI',
  '',
  'Usage:',
  '  node extensions/orca-plugin/scripts/event-store-3fs.mjs <command> [options]',
  '',
  'Commands (read-only by default):',
  '  audit     Scan thread dirs, flag >1 MiB legacy logs, stale index/sidecars, stray scratch logs',
  '  verify    Verify SHA-256 integrity of all segmented manifests (non-zero exit on mismatch)',
  '  migrate   Plan (default dry-run) or execute (--apply) non-destructive legacy migration',
  '  archive   Plan (default dry-run) or execute (--apply) cold segment archiving',
  '  refresh   Refresh .event-index.json and per-thread events/index.json',
  '  bench     Benchmark cold vs incremental refresh on a temporary copy in os.tmpdir()',
  '',
  'Options:',
  '  --dir <threadsDir>        Threads directory (default: ~/.conductor/threads)',
  '  --thread <id>             Target a single thread ID (migrate only)',
  '  --max-segment-bytes <n>   Max segment byte size (migrate only)',
  '  --sparse-stride <n>       Sparse index stride (migrate only)',
  `  --older-than-days <n>     Archive threshold in days (archive only, default: ${DEFAULT_ARCHIVE_OLDER_THAN_DAYS})`,
  '  --apply                   Execute writes for migrate/archive (dry-run without it)',
  '  --json                    Emit machine-readable JSON',
  '  -h, --help                Show this help message'
].join('\n')

const SUBCOMMAND_FLAGS = Object.freeze({
  audit: new Set(['--dir', '--json', '-h', '--help']),
  verify: new Set(['--dir', '--json', '-h', '--help']),
  migrate: new Set([
    '--dir',
    '--thread',
    '--max-segment-bytes',
    '--sparse-stride',
    '--apply',
    '--json',
    '-h',
    '--help'
  ]),
  archive: new Set(['--dir', '--older-than-days', '--apply', '--json', '-h', '--help']),
  refresh: new Set(['--dir', '--json', '-h', '--help']),
  bench: new Set(['--dir', '--json', '-h', '--help'])
})

class CliUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CliUsageError'
    this.exitCode = 2
  }
}

function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < ONE_MIB) return `${(n / 1024).toFixed(1)} KiB`
  if (n < 1024 * ONE_MIB) return `${(n / ONE_MIB).toFixed(2)} MiB`
  return `${(n / (1024 * ONE_MIB)).toFixed(2)} GiB`
}

function formatMs(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return '0.00ms'
  return `${n.toFixed(2)}ms`
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null
    throw err
  }
}

function isSafeThreadId(rawId) {
  if (typeof rawId !== 'string' || !rawId.trim()) return false
  if (rawId !== rawId.trim()) return false
  if (rawId.startsWith('.')) return false
  if (rawId.includes('/') || rawId.includes('\\') || rawId.includes('..') || rawId.includes('\0')) {
    return false
  }
  return true
}

function parsePositiveInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw))) {
    throw new CliUsageError(`Invalid integer for ${flagName}: ${raw}`)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new CliUsageError(`${flagName} must be a positive integer, got: ${raw}`)
  }
  return n
}

function parseNonNegativeNumber(raw, flagName) {
  const s = String(raw).trim()
  if (!s) throw new CliUsageError(`Missing numeric value for ${flagName}`)
  const n = Number(s)
  if (!Number.isFinite(n) || n < 0) {
    throw new CliUsageError(`${flagName} must be a non-negative number, got: ${raw}`)
  }
  return n
}

function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new CliUsageError('Missing subcommand. Expected one of: audit, verify, migrate, archive, refresh, bench')
  }

  const first = String(argv[0])
  if (first === '-h' || first === '--help') {
    return { help: true, json: false }
  }

  const command = first
  const allowedFlags = SUBCOMMAND_FLAGS[command]
  if (!allowedFlags) {
    throw new CliUsageError(
      `Unknown subcommand: ${command}. Expected one of: audit, verify, migrate, archive, refresh, bench`
    )
  }

  const opts = {
    command,
    help: false,
    dir: DEFAULT_THREADS_DIR,
    json: false,
    apply: false,
    thread: null,
    maxSegmentBytes: undefined,
    sparseStride: undefined,
    olderThanDays: DEFAULT_ARCHIVE_OLDER_THAN_DAYS
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = String(argv[i])
    if (!arg.startsWith('-')) {
      throw new CliUsageError(`Unexpected positional argument for ${command}: ${arg}`)
    }
    if (!allowedFlags.has(arg)) {
      throw new CliUsageError(`Invalid option for ${command}: ${arg}`)
    }

    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--apply') {
      opts.apply = true
    } else if (arg === '--dir') {
      const val = argv[++i]
      if (!val || String(val).startsWith('-')) {
        throw new CliUsageError('Missing value for --dir')
      }
      opts.dir = path.resolve(String(val))
    } else if (arg === '--thread') {
      const val = argv[++i]
      if (!val || String(val).startsWith('-')) {
        throw new CliUsageError('Missing value for --thread')
      }
      if (!isSafeThreadId(String(val))) {
        throw new CliUsageError(`Invalid --thread id: ${val}`)
      }
      opts.thread = String(val)
    } else if (arg === '--max-segment-bytes') {
      const val = argv[++i]
      if (val === undefined) throw new CliUsageError('Missing value for --max-segment-bytes')
      opts.maxSegmentBytes = parsePositiveInt(val, '--max-segment-bytes')
    } else if (arg === '--sparse-stride') {
      const val = argv[++i]
      if (val === undefined) throw new CliUsageError('Missing value for --sparse-stride')
      opts.sparseStride = parsePositiveInt(val, '--sparse-stride')
    } else if (arg === '--older-than-days') {
      const val = argv[++i]
      if (val === undefined) throw new CliUsageError('Missing value for --older-than-days')
      opts.olderThanDays = parseNonNegativeNumber(val, '--older-than-days')
    }
  }

  return opts
}

async function resolveDeps(ioDeps) {
  if (ioDeps && typeof ioDeps === 'object') {
    return ioDeps
  }
  const [segmentMod, indexMod, sidecarMod] = await Promise.all([
    import('../worker/orchestrator/event-segment-store.mjs'),
    import('../worker/orchestrator/event-index-store.mjs'),
    import('../worker/orchestrator/event-sidecar-index.mjs')
  ])
  return {
    hasSegmentedEvents: segmentMod.hasSegmentedEvents,
    loadManifest: segmentMod.loadManifest,
    verifyManifestIntegrity: segmentMod.verifyManifestIntegrity,
    archiveColdSegments: segmentMod.archiveColdSegments,
    migrateLegacyEventsFile: segmentMod.migrateLegacyEventsFile,
    refreshCrossThreadEventIndexAsync: indexMod.refreshCrossThreadEventIndexAsync,
    getCrossThreadEventIndexPath: indexMod.getCrossThreadEventIndexPath,
    getThreadSidecarIndexPath: sidecarMod.getThreadSidecarIndexPath,
    loadThreadSidecarIndex: sidecarMod.loadThreadSidecarIndex
  }
}

function assertRequireFn(deps, name) {
  if (typeof deps?.[name] !== 'function') {
    throw new Error(`Missing required dependency function: ${name}`)
  }
}

function inspectThreadsDir(threadsDir) {
  const st = lstatOrNull(threadsDir)
  if (!st) {
    return { exists: false, entries: [], skippedSymlinks: [] }
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symbolic link threads directory: ${threadsDir}`)
  }
  if (!st.isDirectory()) {
    throw new Error(`Threads path is not a directory: ${threadsDir}`)
  }

  const dirents = fs.readdirSync(threadsDir, { withFileTypes: true })
  const entries = []
  const skippedSymlinks = []

  for (const dirent of dirents) {
    const name = dirent.name
    if (name.startsWith('.')) continue
    const fullPath = path.join(threadsDir, name)
    const entryStat = lstatOrNull(fullPath)
    if (!entryStat) continue
    if (entryStat.isSymbolicLink()) {
      skippedSymlinks.push({ name, path: fullPath, reason: 'symlink_dir' })
      continue
    }
    if (!entryStat.isDirectory()) continue
    entries.push({ threadId: name, dir: fullPath })
  }

  entries.sort((a, b) => a.threadId.localeCompare(b.threadId))
  skippedSymlinks.sort((a, b) => a.name.localeCompare(b.name))
  return { exists: true, entries, skippedSymlinks }
}

function findStrayScratchEvents(threadDir, threadId) {
  const scratchRoot = path.join(threadDir, 'scratch')
  const rootStat = lstatOrNull(scratchRoot)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return []
  }

  const found = []
  const stack = [{ dir: scratchRoot, depth: 0 }]

  while (stack.length > 0) {
    const current = stack.pop()
    if (current.depth > MAX_SCRATCH_WALK_DEPTH) continue

    let dirents
    try {
      dirents = fs.readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const dirent of dirents) {
      const fullPath = path.join(current.dir, dirent.name)
      const st = lstatOrNull(fullPath)
      if (!st || st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        stack.push({ dir: fullPath, depth: current.depth + 1 })
      } else if (st.isFile() && dirent.name === 'events.jsonl') {
        found.push({
          threadId,
          path: fullPath,
          relativePath: path.relative(threadDir, fullPath).replace(/\\/g, '/'),
          sizeBytes: Number(st.size) || 0
        })
      }
    }
  }

  found.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return found
}

function getLatestSourceMtimeMs(threadDir) {
  let latest = 0
  const eventsPath = path.join(threadDir, 'events.jsonl')
  const eventsStat = lstatOrNull(eventsPath)
  if (eventsStat && !eventsStat.isSymbolicLink() && eventsStat.isFile()) {
    latest = Math.max(latest, Number(eventsStat.mtimeMs) || 0)
  }
  const manifestPath = path.join(threadDir, 'events', 'manifest.json')
  const manifestStat = lstatOrNull(manifestPath)
  if (manifestStat && !manifestStat.isSymbolicLink() && manifestStat.isFile()) {
    latest = Math.max(latest, Number(manifestStat.mtimeMs) || 0)
  }
  return latest
}

function writeOut(stream, text) {
  if (stream && typeof stream.write === 'function') {
    stream.write(text)
  }
}

function emitOutput(io, opts, payload, humanLines) {
  if (opts.json) {
    writeOut(io.stdout, `${JSON.stringify(payload, null, 2)}\n`)
  } else {
    writeOut(io.stdout, `${humanLines.join('\n')}\n`)
  }
}

function runAudit(opts, deps, io, nowMs) {
  assertRequireFn(deps, 'hasSegmentedEvents')
  assertRequireFn(deps, 'loadManifest')
  assertRequireFn(deps, 'getCrossThreadEventIndexPath')
  assertRequireFn(deps, 'getThreadSidecarIndexPath')
  assertRequireFn(deps, 'loadThreadSidecarIndex')

  const scan = inspectThreadsDir(opts.dir)
  const indexPath = deps.getCrossThreadEventIndexPath(opts.dir)
  const indexStat = lstatOrNull(indexPath)
  const indexIsSymlink = Boolean(indexStat && indexStat.isSymbolicLink())
  const indexExists = Boolean(indexStat && !indexIsSymlink && indexStat.isFile())
  const indexMtimeMs = indexExists ? Number(indexStat.mtimeMs) || 0 : null

  const threads = []
  const blindSpotThreads = []
  const strayScratchEvents = []
  const staleIndexThreads = []
  const staleSidecarThreads = []
  const skippedSymlinks = [...scan.skippedSymlinks]

  let segmentedCount = 0
  let legacyCount = 0
  let emptyCount = 0
  let legacyEventsTotalBytes = 0
  let sidecarPresentCount = 0
  let sidecarMissingCount = 0
  let sidecarFreshCount = 0
  let sidecarStaleCount = 0

  for (const { threadId, dir } of scan.entries) {
    const eventsPath = path.join(dir, 'events.jsonl')
    const eventsStat = lstatOrNull(eventsPath)
    const eventsSymlink = Boolean(eventsStat && eventsStat.isSymbolicLink())
    if (eventsSymlink) {
      skippedSymlinks.push({ name: `${threadId}/events.jsonl`, path: eventsPath, reason: 'symlink_events_file' })
    }
    const eventsExists = Boolean(eventsStat && !eventsSymlink && eventsStat.isFile())
    const eventsBytes = eventsExists ? Number(eventsStat.size) || 0 : 0
    if (eventsExists) legacyEventsTotalBytes += eventsBytes

    const manifestPath = path.join(dir, 'events', 'manifest.json')
    const manifestStat = lstatOrNull(manifestPath)
    const manifestSymlink = Boolean(manifestStat && manifestStat.isSymbolicLink())
    if (manifestSymlink) {
      skippedSymlinks.push({ name: `${threadId}/events/manifest.json`, path: manifestPath, reason: 'symlink_manifest' })
    }

    const segmented = !manifestSymlink && Boolean(deps.hasSegmentedEvents(dir))
    let segmentCount = 0
    if (segmented) {
      segmentedCount += 1
      const manifest = deps.loadManifest(dir)
      if (Array.isArray(manifest?.segments)) segmentCount = manifest.segments.length
    } else if (eventsExists) {
      legacyCount += 1
    } else {
      emptyCount += 1
    }

    const blindSpot = eventsExists && eventsBytes > ONE_MIB
    if (blindSpot) {
      blindSpotThreads.push({
        threadId,
        sizeBytes: eventsBytes,
        sizeHuman: formatBytes(eventsBytes),
        segmented,
        path: eventsPath
      })
    }

    const latestSourceMtimeMs = getLatestSourceMtimeMs(dir)
    if (indexExists && latestSourceMtimeMs > indexMtimeMs) {
      staleIndexThreads.push(threadId)
    }

    const sidecarPath = deps.getThreadSidecarIndexPath(dir)
    const sidecarStat = lstatOrNull(sidecarPath)
    let sidecarStatus = 'missing'
    if (sidecarStat?.isSymbolicLink()) {
      sidecarStatus = 'symlink'
      sidecarStaleCount += 1
      staleSidecarThreads.push({ threadId, sidecarPath, reason: 'symlink' })
      skippedSymlinks.push({ name: `${threadId}/events/index.json`, path: sidecarPath, reason: 'symlink_sidecar' })
    } else if (sidecarStat && sidecarStat.isFile()) {
      sidecarPresentCount += 1
      const loaded = deps.loadThreadSidecarIndex(dir, { expectedThreadId: threadId })
      if (!loaded) {
        sidecarStatus = 'corrupt'
        sidecarStaleCount += 1
        staleSidecarThreads.push({ threadId, sidecarPath, reason: 'corrupt_or_invalid' })
      } else if (latestSourceMtimeMs > (Number(sidecarStat.mtimeMs) || 0)) {
        sidecarStatus = 'stale'
        sidecarStaleCount += 1
        staleSidecarThreads.push({ threadId, sidecarPath, reason: 'older_than_source' })
      } else {
        sidecarStatus = 'fresh'
        sidecarFreshCount += 1
      }
    } else {
      sidecarMissingCount += 1
      if (segmented || eventsExists) {
        staleSidecarThreads.push({ threadId, sidecarPath, reason: 'missing' })
      }
    }

    const stray = findStrayScratchEvents(dir, threadId)
    strayScratchEvents.push(...stray)

    threads.push({
      threadId,
      mode: segmented ? 'segmented' : eventsExists ? 'legacy' : 'empty',
      eventsJsonlExists: eventsExists,
      eventsJsonlBytes: eventsBytes,
      eventsJsonlSymlink: eventsSymlink,
      blindSpot,
      segmentCount,
      manifestPath: segmented ? manifestPath : null,
      sidecarPath,
      sidecarStatus,
      strayScratchCount: stray.length
    })
  }

  let indexStale = false
  let indexStaleReason = null
  if (indexIsSymlink) {
    indexStale = true
    indexStaleReason = 'symlink'
  } else if (!indexExists) {
    if (segmentedCount + legacyCount > 0) {
      indexStale = true
      indexStaleReason = 'missing'
    }
  } else if (staleIndexThreads.length > 0) {
    indexStale = true
    indexStaleReason = 'older_than_source'
  }

  const report = {
    ok: true,
    command: 'audit',
    threadsDir: opts.dir,
    dirExists: scan.exists,
    threadCount: threads.length,
    segmentedCount,
    legacyCount,
    emptyCount,
    legacyEventsTotalBytes,
    blindSpotThresholdBytes: ONE_MIB,
    blindSpotThreads,
    skippedSymlinks,
    crossThreadIndex: {
      path: indexPath,
      exists: indexExists,
      isSymlink: indexIsSymlink,
      sizeBytes: indexExists ? Number(indexStat.size) || 0 : null,
      mtimeMs: indexMtimeMs,
      ageMs: indexExists ? Math.max(0, nowMs - indexMtimeMs) : null,
      stale: indexStale,
      staleReason: indexStaleReason,
      staleThreads: staleIndexThreads
    },
    sidecars: {
      presentCount: sidecarPresentCount,
      missingCount: sidecarMissingCount,
      freshCount: sidecarFreshCount,
      staleCount: sidecarStaleCount,
      staleThreads: staleSidecarThreads
    },
    strayScratchEvents,
    threads
  }

  const lines = [
    `Audit: ${opts.dir}${scan.exists ? '' : ' (directory does not exist)'}`,
    `  Threads: ${report.threadCount} (segmented=${segmentedCount}, legacy=${legacyCount}, empty=${emptyCount})`,
    `  Legacy events.jsonl total: ${formatBytes(legacyEventsTotalBytes)}`,
    `  >1 MiB blind-spot threads: ${blindSpotThreads.length}`,
    ...blindSpotThreads.map((t) => `    - ${t.threadId}: ${t.sizeHuman}${t.segmented ? ' (segmented)' : ' (legacy)'}`),
    `  Cross-thread index: ${indexExists ? (indexStale ? `STALE (${indexStaleReason})` : 'fresh') : indexIsSymlink ? 'SYMLINK (unsafe)' : 'MISSING'}`,
    `    path=${indexPath}${indexExists ? `, age=${Math.round(report.crossThreadIndex.ageMs / 1000)}s` : ''}`,
    `  Sidecars: fresh=${sidecarFreshCount}, stale=${sidecarStaleCount}, missing=${sidecarMissingCount}`,
    `  Stray scratch events.jsonl: ${strayScratchEvents.length}`,
    ...strayScratchEvents.map((s) => `    - ${s.threadId}/${s.relativePath} (${formatBytes(s.sizeBytes)})`),
    `  Skipped symlinks: ${skippedSymlinks.length}`
  ]

  emitOutput(io, opts, report, lines)
  return 0
}

function isIntegrityFailure(res) {
  if (!res || typeof res !== 'object') return true
  if (res.ok === false || res.valid === false) return true
  if (Array.isArray(res.mismatches) && res.mismatches.length > 0) return true
  if (Array.isArray(res.errors) && res.errors.length > 0) return true
  if (Array.isArray(res.missing) && res.missing.length > 0) return true
  if (Array.isArray(res.corrupt) && res.corrupt.length > 0) return true
  return false
}

function runVerify(opts, deps, io) {
  assertRequireFn(deps, 'hasSegmentedEvents')
  assertRequireFn(deps, 'verifyManifestIntegrity')

  const scan = inspectThreadsDir(opts.dir)
  const results = []
  let verifiedCount = 0
  let failedCount = 0
  let skippedLegacyCount = 0

  for (const { threadId, dir } of scan.entries) {
    const manifestPath = path.join(dir, 'events', 'manifest.json')
    const manifestStat = lstatOrNull(manifestPath)
    if (manifestStat?.isSymbolicLink()) {
      failedCount += 1
      results.push({ threadId, ok: false, error: 'manifest.json is a symbolic link' })
      continue
    }

    if (!deps.hasSegmentedEvents(dir)) {
      skippedLegacyCount += 1
      continue
    }

    try {
      const res = deps.verifyManifestIntegrity(dir)
      if (isIntegrityFailure(res)) {
        failedCount += 1
        results.push({ threadId, ok: false, detail: res })
      } else {
        verifiedCount += 1
        results.push({ threadId, ok: true, detail: res })
      }
    } catch (err) {
      failedCount += 1
      results.push({ threadId, ok: false, error: err?.message || String(err) })
    }
  }

  const ok = failedCount === 0
  const payload = {
    ok,
    command: 'verify',
    threadsDir: opts.dir,
    verifiedCount,
    failedCount,
    skippedLegacyCount,
    skippedSymlinks: scan.skippedSymlinks,
    results
  }

  const lines = [
    `Verify: ${opts.dir} — ${ok ? 'OK' : 'FAILED'}`,
    `  Verified: ${verifiedCount}, Failed: ${failedCount}, Legacy skipped: ${skippedLegacyCount}, Symlinks skipped: ${scan.skippedSymlinks.length}`,
    ...results
      .filter((r) => !r.ok)
      .map((r) => `    - FAIL ${r.threadId}: ${r.error || JSON.stringify(r.detail)}`)
  ]

  emitOutput(io, opts, payload, lines)
  return ok ? 0 : 1
}

function runMigrate(opts, deps, io) {
  assertRequireFn(deps, 'hasSegmentedEvents')
  if (opts.apply) {
    assertRequireFn(deps, 'migrateLegacyEventsFile')
  }

  let targets = []
  let skippedSymlinks = []
  if (opts.thread) {
    const dir = path.join(opts.dir, opts.thread)
    const dirStat = lstatOrNull(dir)
    if (!dirStat) {
      throw new Error(`Thread directory not found: ${dir}`)
    }
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing to migrate symbolic link thread directory: ${dir}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`Thread path is not a directory: ${dir}`)
    }
    targets = [{ threadId: opts.thread, dir }]
  } else {
    const scan = inspectThreadsDir(opts.dir)
    targets = scan.entries
    skippedSymlinks = scan.skippedSymlinks
  }

  const migrateOpts = {}
  if (opts.maxSegmentBytes !== undefined) migrateOpts.maxSegmentBytes = opts.maxSegmentBytes
  if (opts.sparseStride !== undefined) migrateOpts.sparseStride = opts.sparseStride

  const items = []
  let plannedCount = 0
  let migratedCount = 0
  let skippedCount = 0
  let failedCount = 0

  for (const { threadId, dir } of targets) {
    const eventsPath = path.join(dir, 'events.jsonl')
    const eventsStat = lstatOrNull(eventsPath)
    if (eventsStat?.isSymbolicLink()) {
      failedCount += 1
      items.push({ threadId, action: 'error_symlink', error: 'events.jsonl is a symbolic link' })
      continue
    }

    if (deps.hasSegmentedEvents(dir)) {
      skippedCount += 1
      items.push({ threadId, action: 'skip_already_segmented' })
      continue
    }

    if (!eventsStat || !eventsStat.isFile()) {
      skippedCount += 1
      items.push({ threadId, action: 'skip_no_legacy_file' })
      continue
    }

    const legacySizeBytes = Number(eventsStat.size) || 0
    if (!opts.apply) {
      plannedCount += 1
      items.push({
        threadId,
        action: 'would_migrate',
        legacySizeBytes,
        preservesLegacy: true,
        options: migrateOpts
      })
      continue
    }

    try {
      const res = deps.migrateLegacyEventsFile(dir, threadId, migrateOpts)
      const afterStat = lstatOrNull(eventsPath)
      const legacyPreserved = Boolean(afterStat && !afterStat.isSymbolicLink() && afterStat.isFile())
      if (res?.ok === false || !legacyPreserved) {
        failedCount += 1
        items.push({
          threadId,
          action: 'failed',
          legacyPreserved,
          error: !legacyPreserved ? 'legacy events.jsonl missing after migration' : res?.error || 'migration failed',
          detail: res
        })
      } else {
        migratedCount += 1
        items.push({
          threadId,
          action: 'migrated',
          legacySizeBytes,
          legacyPreserved: true,
          detail: res
        })
      }
    } catch (err) {
      failedCount += 1
      items.push({ threadId, action: 'failed', error: err?.message || String(err) })
    }
  }

  const ok = failedCount === 0
  const payload = {
    ok,
    command: 'migrate',
    mode: opts.apply ? 'apply' : 'dry-run',
    threadsDir: opts.dir,
    plannedCount,
    migratedCount,
    skippedCount,
    failedCount,
    skippedSymlinks,
    items
  }

  const lines = [
    `Migrate (${payload.mode}): ${opts.dir}`,
    opts.apply
      ? `  Migrated: ${migratedCount}, Skipped: ${skippedCount}, Failed: ${failedCount}`
      : `  Would migrate: ${plannedCount}, Skipped: ${skippedCount}, Failed: ${failedCount} (pass --apply to execute)`,
    ...items
      .filter((i) => i.action === 'would_migrate' || i.action === 'migrated' || i.action.startsWith('fail') || i.action.startsWith('error'))
      .map((i) => `    - ${i.threadId}: ${i.action}${i.legacySizeBytes !== undefined ? ` (${formatBytes(i.legacySizeBytes)})` : ''}${i.error ? ` — ${i.error}` : ''}`)
  ]

  emitOutput(io, opts, payload, lines)
  return ok ? 0 : 1
}

function countEligibleArchiveSegments(manifest, olderThanMs, nowMs) {
  if (!Array.isArray(manifest?.segments)) return []
  const eligible = []
  for (const seg of manifest.segments) {
    if (!seg || typeof seg !== 'object') continue
    if (seg.compressed || seg.archived) continue
    if (seg.sealed === false) continue
    const ts = Number(seg.tsMax ?? seg.maxTs ?? seg.lastTs ?? seg.closedAtMs ?? seg.mtimeMs ?? NaN)
    if (Number.isFinite(ts) && nowMs - ts >= olderThanMs) {
      eligible.push(seg.id ?? seg.file ?? seg.filename ?? null)
    }
  }
  return eligible
}

function runArchive(opts, deps, io, nowMs) {
  assertRequireFn(deps, 'hasSegmentedEvents')
  assertRequireFn(deps, 'loadManifest')
  if (opts.apply) {
    assertRequireFn(deps, 'archiveColdSegments')
  }

  const scan = inspectThreadsDir(opts.dir)
  const olderThanMs = opts.olderThanDays * 86_400_000
  const cutoffMs = nowMs - olderThanMs
  const items = []
  let plannedThreads = 0
  let plannedSegments = 0
  let archivedThreads = 0
  let failedCount = 0

  for (const { threadId, dir } of scan.entries) {
    if (!deps.hasSegmentedEvents(dir)) continue

    if (!opts.apply) {
      const manifest = deps.loadManifest(dir)
      const eligible = countEligibleArchiveSegments(manifest, olderThanMs, nowMs)
      if (eligible.length > 0) {
        plannedThreads += 1
        plannedSegments += eligible.length
      }
      items.push({
        threadId,
        action: eligible.length > 0 ? 'would_archive' : 'skip_no_cold_segments',
        eligibleCount: eligible.length,
        eligibleSegments: eligible
      })
      continue
    }

    try {
      const res = deps.archiveColdSegments(dir, {
        olderThanMs,
        nowMs
      })
      if (res?.ok === false || (Array.isArray(res?.errors) && res.errors.length > 0)) {
        failedCount += 1
        items.push({
          threadId,
          action: 'failed',
          error: res?.error || res?.errors?.[0]?.reason || 'archive failed',
          detail: res
        })
      } else {
        archivedThreads += 1
        items.push({ threadId, action: 'archived', detail: res })
      }
    } catch (err) {
      failedCount += 1
      items.push({ threadId, action: 'failed', error: err?.message || String(err) })
    }
  }

  const ok = failedCount === 0
  const payload = {
    ok,
    command: 'archive',
    mode: opts.apply ? 'apply' : 'dry-run',
    threadsDir: opts.dir,
    olderThanDays: opts.olderThanDays,
    cutoffMs,
    plannedThreads,
    plannedSegments,
    archivedThreads,
    failedCount,
    skippedSymlinks: scan.skippedSymlinks,
    items
  }

  const lines = [
    `Archive (${payload.mode}, older-than=${opts.olderThanDays}d): ${opts.dir}`,
    opts.apply
      ? `  Processed threads: ${archivedThreads}, Failed: ${failedCount}`
      : `  Would archive: ${plannedSegments} segment(s) across ${plannedThreads} thread(s) (pass --apply to execute)`,
    ...items
      .filter((i) => i.action === 'would_archive' || i.action === 'archived' || i.action === 'failed')
      .map((i) => `    - ${i.threadId}: ${i.action}${i.eligibleCount !== undefined ? ` (${i.eligibleCount})` : ''}${i.error ? ` — ${i.error}` : ''}`)
  ]

  emitOutput(io, opts, payload, lines)
  return ok ? 0 : 1
}

async function runRefresh(opts, deps, io) {
  assertRequireFn(deps, 'refreshCrossThreadEventIndexAsync')
  assertRequireFn(deps, 'getCrossThreadEventIndexPath')

  const st = lstatOrNull(opts.dir)
  if (st?.isSymbolicLink()) {
    throw new Error(`Refusing to refresh symbolic link threads directory: ${opts.dir}`)
  }

  const started = performance.now()
  const res = await deps.refreshCrossThreadEventIndexAsync({
    threadsBaseDir: opts.dir,
    persist: true
  })
  const elapsedMs = performance.now() - started
  const ok = res?.ok !== false

  const payload = {
    ok,
    command: 'refresh',
    threadsDir: opts.dir,
    indexPath: res?.indexPath || deps.getCrossThreadEventIndexPath(opts.dir),
    threadsScanned: Number(res?.threadsScanned) || 0,
    threadsRebuilt: Number(res?.threadsRebuilt) || 0,
    prunedThreads: Number(res?.prunedThreads) || 0,
    persisted: Boolean(res?.persisted),
    rebuiltFromCorrupt: Boolean(res?.rebuiltFromCorrupt),
    elapsedMs: Number(elapsedMs.toFixed(3))
  }

  const lines = [
    `Refresh: ${opts.dir} — ${ok ? 'OK' : 'FAILED'} (${formatMs(elapsedMs)})`,
    `  Index: ${payload.indexPath}`,
    `  Scanned: ${payload.threadsScanned}, Rebuilt: ${payload.threadsRebuilt}, Pruned: ${payload.prunedThreads}, Persisted: ${payload.persisted}`
  ]

  emitOutput(io, opts, payload, lines)
  return ok ? 0 : 1
}

function copyTreeNoSymlinks(srcDir, dstDir) {
  let bytes = 0
  const st = lstatOrNull(srcDir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return bytes
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 })
  for (const dirent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (dirent.name.startsWith('.')) continue
    const srcPath = path.join(srcDir, dirent.name)
    const dstPath = path.join(dstDir, dirent.name)
    const entryStat = lstatOrNull(srcPath)
    if (!entryStat || entryStat.isSymbolicLink()) continue
    if (entryStat.isDirectory()) {
      bytes += copyTreeNoSymlinks(srcPath, dstPath)
    } else if (entryStat.isFile()) {
      fs.copyFileSync(srcPath, dstPath)
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(dstPath, 0o600)
        } catch {
          // ignore restricted fs chmod errors
        }
      }
      bytes += Number(entryStat.size) || 0
    }
  }
  return bytes
}

function copyThreadsForBench(sourceDir, tempDir) {
  const scan = inspectThreadsDir(sourceDir)
  let copiedThreads = 0
  let copiedBytes = 0

  for (const { threadId, dir } of scan.entries) {
    const dstThreadDir = path.join(tempDir, threadId)
    let threadCopied = false

    const eventsSrc = path.join(dir, 'events.jsonl')
    const eventsStat = lstatOrNull(eventsSrc)
    if (eventsStat && !eventsStat.isSymbolicLink() && eventsStat.isFile()) {
      fs.mkdirSync(dstThreadDir, { recursive: true, mode: 0o700 })
      const eventsDst = path.join(dstThreadDir, 'events.jsonl')
      fs.copyFileSync(eventsSrc, eventsDst)
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(eventsDst, 0o600)
        } catch {
          // ignore restricted fs chmod errors
        }
      }
      copiedBytes += Number(eventsStat.size) || 0
      threadCopied = true
    }

    const segsSrc = path.join(dir, 'events')
    const segsStat = lstatOrNull(segsSrc)
    if (segsStat && !segsStat.isSymbolicLink() && segsStat.isDirectory()) {
      copiedBytes += copyTreeNoSymlinks(segsSrc, path.join(dstThreadDir, 'events'))
      const copiedSidecar = path.join(dstThreadDir, 'events', 'index.json')
      if (lstatOrNull(copiedSidecar)) {
        fs.unlinkSync(copiedSidecar)
      }
      threadCopied = true
    }

    if (threadCopied) copiedThreads += 1
  }

  return { copiedThreads, copiedBytes, skippedSymlinks: scan.skippedSymlinks }
}

async function runBench(opts, deps, io) {
  assertRequireFn(deps, 'refreshCrossThreadEventIndexAsync')
  assertRequireFn(deps, 'getCrossThreadEventIndexPath')

  const srcStat = lstatOrNull(opts.dir)
  if (!srcStat) {
    throw new Error(`Threads directory not found: ${opts.dir}`)
  }
  if (srcStat.isSymbolicLink()) {
    throw new Error(`Refusing to benchmark symbolic link threads directory: ${opts.dir}`)
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-3fs-bench-'))
  try {
    const copied = copyThreadsForBench(opts.dir, tempDir)
    const coldIndexPath = deps.getCrossThreadEventIndexPath(tempDir)
    if (lstatOrNull(coldIndexPath)) {
      fs.unlinkSync(coldIndexPath)
    }

    const coldStart = performance.now()
    const coldRes = await deps.refreshCrossThreadEventIndexAsync({
      threadsBaseDir: tempDir,
      persist: true
    })
    const coldMs = performance.now() - coldStart

    const incStart = performance.now()
    const incRes = await deps.refreshCrossThreadEventIndexAsync({
      threadsBaseDir: tempDir,
      persist: true
    })
    const incMs = performance.now() - incStart

    const speedup = Number((coldMs / Math.max(incMs, 0.001)).toFixed(2))
    const payload = {
      ok: coldRes?.ok !== false && incRes?.ok !== false,
      command: 'bench',
      sourceDir: opts.dir,
      tempDirCleaned: true,
      copiedThreads: copied.copiedThreads,
      copiedBytes: copied.copiedBytes,
      skippedSymlinks: copied.skippedSymlinks,
      cold: {
        elapsedMs: Number(coldMs.toFixed(3)),
        threadsScanned: Number(coldRes?.threadsScanned) || 0,
        threadsRebuilt: Number(coldRes?.threadsRebuilt) || 0,
        persisted: Boolean(coldRes?.persisted)
      },
      incremental: {
        elapsedMs: Number(incMs.toFixed(3)),
        threadsScanned: Number(incRes?.threadsScanned) || 0,
        threadsRebuilt: Number(incRes?.threadsRebuilt) || 0,
        persisted: Boolean(incRes?.persisted)
      },
      speedup
    }

    const lines = [
      `Bench (read-only temp copy): ${opts.dir}`,
      `  Copied: ${copied.copiedThreads} thread(s), ${formatBytes(copied.copiedBytes)}`,
      `  Cold full refresh:    ${formatMs(coldMs)} (rebuilt=${payload.cold.threadsRebuilt})`,
      `  Incremental refresh:  ${formatMs(incMs)} (rebuilt=${payload.incremental.threadsRebuilt})`,
      `  Speedup:              ${speedup}x`
    ]

    emitOutput(io, opts, payload, lines)
    return payload.ok ? 0 : 1
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function runCli(argv = [], io = {}) {
  const safeIo = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    deps: io.deps ?? null,
    now: typeof io.now === 'function' ? io.now : () => Date.now()
  }

  let opts
  try {
    opts = parseArgs(argv)
  } catch (err) {
    const code = err instanceof CliUsageError ? err.exitCode : 2
    writeOut(safeIo.stderr, `Error: ${err?.message || String(err)}\n`)
    return code
  }

  if (opts.help) {
    writeOut(safeIo.stdout, `${USAGE_TEXT}\n`)
    return 0
  }

  try {
    const deps = await resolveDeps(safeIo.deps)
    const nowMs = safeIo.now()
    if (opts.command === 'audit') return runAudit(opts, deps, safeIo, nowMs)
    if (opts.command === 'verify') return runVerify(opts, deps, safeIo)
    if (opts.command === 'migrate') return runMigrate(opts, deps, safeIo)
    if (opts.command === 'archive') return runArchive(opts, deps, safeIo, nowMs)
    if (opts.command === 'refresh') return await runRefresh(opts, deps, safeIo)
    if (opts.command === 'bench') return await runBench(opts, deps, safeIo)
    throw new CliUsageError(`Unhandled subcommand: ${opts.command}`)
  } catch (err) {
    if (opts.json) {
      writeOut(safeIo.stderr, `${JSON.stringify({ ok: false, command: opts.command, error: err?.message || String(err) })}\n`)
    } else {
      writeOut(safeIo.stderr, `Error: ${err?.message || String(err)}\n`)
    }
    return err instanceof CliUsageError ? err.exitCode : 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = Number.isInteger(code) ? code : 0
    },
    (err) => {
      process.stderr.write(`Error: ${err?.message || String(err)}\n`)
      process.exitCode = 1
    }
  )
}
