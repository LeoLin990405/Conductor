#!/usr/bin/env node
/**
 * event-memfw-bridge.mjs — Conductor 3FS ↔ memfw Bridge & Dream Maintenance CLI (v17.4)
 *
 * Safe-by-default CLI (read-only / dry-run unless `--apply` is explicitly passed):
 *   stats  [--threads-dir <dir>] [--min-events <n>] [--json]
 *   export [--threads-dir <dir>] [--out <dir>] [--thread <id>] [--min-events <n>] [--apply] [--json]
 *   dream  [--vault <dir>] [--focus <text>] [--source-name <name>] [--min-events <n>]
 *          [--skills] [--from-queue] [--list]
 *          [--shadow-systemone] [--endpoint <url>] [--shadow-log <path>] [--apply] [--json]
 *
 * Exports `runCli(argv, io)` with optional injectable `io.deps`, `io.stdout`, `io.stderr`.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_THREADS_DIR = path.join(os.homedir(), '.conductor', 'threads')
export const DEFAULT_VAULT_DIR = path.join(os.homedir(), '.local', 'share', 'memfw', 'vault')
export const DEFAULT_SYSTEMONE_ENDPOINT = 'http://127.0.0.1:8095/v1/systemone'
export const DEFAULT_MIN_EVENTS = 2

const EXPORT_FILENAMES = Object.freeze(['conductor-turns.jsonl', 'dream-signals.jsonl', 'dream-clusters.json'])
const VALID_POLARITIES = new Set(['support', 'contradict', 'neutral'])
const VAULT_MARKER_NAMES = Object.freeze(['vault.yaml', 'vault.toml', 'memfw.toml', 'memories', '_candidates'])

const USAGE_TEXT = [
  'Conductor 3FS <-> memfw Bridge & Dream Maintenance CLI',
  '',
  'Usage:',
  '  node extensions/orca-plugin/scripts/event-memfw-bridge.mjs <command> [options]',
  '',
  'Commands (read-only / dry-run by default):',
  '  stats   Scan threads (persist: false) and report event-to-cluster compression stats',
  '  export  Plan (default dry-run) or write (--apply) 0o600 redacted bridge exports',
  '  dream   Run memfw dream / skills (default dry-run), list staged dreams, or shadow-compare',
  '',
  'Options:',
  '  --threads-dir <dir>    Threads directory (default: ~/.conductor/threads)',
  '  --out <dir>            Output directory for redacted exports (export; required with --apply)',
  '  --thread <id>          Target a single thread ID (export only)',
  `  --min-events <n>       Minimum events / independent threads, >= 2 (default: ${DEFAULT_MIN_EVENTS})`,
  '  --vault <dir>          memfw vault directory (default: ~/.local/share/memfw/vault)',
  '  --focus <text>         Focus topic for dream run (dream only)',
  '  --source-name <name>   Source name filter for dream run/skills (dream only)',
  '  --skills               Run memfw dream skills instead of dream run (dream only)',
  '  --from-queue           Read skill inputs from queue (dream --skills only)',
  '  --list                 List staged dreams read-only (dream only)',
  '  --shadow-systemone     Run non-overriding SystemOne shadow comparison (dream only)',
  `  --endpoint <url>       SystemOne URL (default: ${DEFAULT_SYSTEMONE_ENDPOINT})`,
  '  --shadow-log <path>    Outside-vault shadow JSONL path (required with --shadow-systemone)',
  '  --apply                Execute writes / non-dry-run execution',
  '  --json                 Emit machine-readable JSON',
  '  -h, --help             Show this help message'
].join('\n')

const SUBCOMMAND_FLAGS = Object.freeze({
  stats: new Set(['--threads-dir', '--min-events', '--json', '-h', '--help']),
  export: new Set(['--threads-dir', '--out', '--thread', '--min-events', '--apply', '--json', '-h', '--help']),
  dream: new Set([
    '--vault', '--focus', '--source-name', '--min-events', '--skills', '--from-queue',
    '--list', '--shadow-systemone', '--endpoint', '--shadow-log', '--apply', '--json', '-h', '--help'
  ])
})

const BOOL_FLAGS = Object.freeze({
  '--json': 'json',
  '--apply': 'apply',
  '--skills': 'skills',
  '--from-queue': 'fromQueue',
  '--list': 'list',
  '--shadow-systemone': 'shadowSystemOne'
})

class CliUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CliUsageError'
    this.exitCode = 2
  }
}

const writeOut = (stream, text) => {
  if (stream && typeof stream.write === 'function') stream.write(text)
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null
    throw err
  }
}

function resolveForCompare(targetPath) {
  const abs = path.resolve(targetPath)
  const suffix = []
  let cur = abs
  while (true) {
    try {
      const real = fs.realpathSync(cur)
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return abs
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      suffix.push(path.basename(cur))
      cur = parent
    }
  }
}

function isPathInside(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isSafeThreadId(rawId) {
  if (typeof rawId !== 'string' || !rawId.trim() || rawId !== rawId.trim() || rawId.startsWith('.')) return false
  return !rawId.includes('/') && !rawId.includes('\\') && !rawId.includes('..') && !rawId.includes('\0')
}

function parseMinEvents(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) throw new CliUsageError(`Invalid integer for --min-events: ${raw}`)
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 2) throw new CliUsageError(`--min-events must be an integer >= 2, got: ${raw}`)
  return n
}

function parseHttpUrl(raw, flagName) {
  const text = String(raw ?? '').trim()
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new CliUsageError(`Invalid URL for ${flagName}: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError(`${flagName} must use http: or https:, got: ${raw}`)
  }
  return text
}

function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1]
  if (next === undefined || String(next).trim() === '' || String(next).startsWith('-')) {
    throw new CliUsageError(`Missing value for ${flagName}`)
  }
  return String(next)
}

function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new CliUsageError('Missing subcommand. Expected one of: stats, export, dream')
  }
  const first = String(argv[0])
  if (first === '-h' || first === '--help') return { help: true, json: false }

  const command = first
  const allowedFlags = SUBCOMMAND_FLAGS[command]
  if (!allowedFlags) throw new CliUsageError(`Unknown subcommand: ${command}. Expected one of: stats, export, dream`)

  const opts = {
    command, help: false, json: false, apply: false,
    threadsDir: DEFAULT_THREADS_DIR, out: null, thread: null, minEvents: DEFAULT_MIN_EVENTS,
    vault: DEFAULT_VAULT_DIR, focus: null, sourceName: null,
    skills: false, fromQueue: false, list: false,
    shadowSystemOne: false, endpoint: DEFAULT_SYSTEMONE_ENDPOINT, shadowLog: null
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = String(argv[i])
    if (!arg.startsWith('-')) throw new CliUsageError(`Unexpected positional argument for ${command}: ${arg}`)
    if (!allowedFlags.has(arg)) throw new CliUsageError(`Invalid option for ${command}: ${arg}`)

    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg in BOOL_FLAGS) {
      opts[BOOL_FLAGS[arg]] = true
    } else {
      const val = readFlagValue(argv, i, arg)
      i += 1
      if (arg === '--threads-dir') opts.threadsDir = path.resolve(val)
      else if (arg === '--out') opts.out = path.resolve(val)
      else if (arg === '--vault') opts.vault = path.resolve(val)
      else if (arg === '--shadow-log') opts.shadowLog = path.resolve(val)
      else if (arg === '--focus') opts.focus = val.trim()
      else if (arg === '--source-name') opts.sourceName = val.trim()
      else if (arg === '--min-events') opts.minEvents = parseMinEvents(val)
      else if (arg === '--endpoint') opts.endpoint = parseHttpUrl(val, '--endpoint')
      else if (arg === '--thread') {
        if (!isSafeThreadId(val)) throw new CliUsageError(`Invalid --thread id: ${val}`)
        opts.thread = val
      }
    }
  }

  if (opts.help) return opts
  if (command === 'export' && opts.apply && !opts.out) throw new CliUsageError('export --apply requires --out <dir>')
  if (command === 'dream') {
    if (opts.list && opts.skills) throw new CliUsageError('--list and --skills are mutually exclusive')
    if (opts.fromQueue && !opts.skills) throw new CliUsageError('--from-queue requires --skills')
    if (opts.shadowSystemOne && opts.list) throw new CliUsageError('--shadow-systemone cannot be combined with --list')
    if (opts.shadowSystemOne && !opts.shadowLog) throw new CliUsageError('--shadow-systemone requires --shadow-log <path>')
  }
  return opts
}

function assertNotSymlinkDir(dirPath, label, { mustExist = false } = {}) {
  const st = lstatOrNull(dirPath)
  if (!st) {
    if (mustExist) throw new Error(`${label} not found: ${dirPath}`)
    return
  }
  if (st.isSymbolicLink()) throw new Error(`Refusing symbolic link ${label}: ${dirPath}`)
  if (!st.isDirectory()) throw new Error(`${label} is not a directory: ${dirPath}`)
}

function isInsideKnownVault(outDir) {
  const candidate = resolveForCompare(outDir)
  const memfwRoot = path.join(os.homedir(), '.local', 'share', 'memfw')
  for (const name of ['vault', 'fleet-vault']) {
    const known = path.join(memfwRoot, name)
    if (isPathInside(candidate, resolveForCompare(known))) return known
  }
  let cur = path.resolve(outDir)
  while (true) {
    if (lstatOrNull(path.join(cur, '.memfw'))) return cur
    if (lstatOrNull(path.join(cur, '.git')) && VAULT_MARKER_NAMES.some((m) => lstatOrNull(path.join(cur, m)))) {
      return cur
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function assertSafeExportOutDir(outDir) {
  assertNotSymlinkDir(outDir, 'export output directory')
  const vaultAncestor = isInsideKnownVault(outDir)
  if (vaultAncestor) throw new Error(`Refusing to write bridge exports inside memfw vault: ${vaultAncestor}`)
  for (const filename of EXPORT_FILENAMES) {
    const filePath = path.join(outDir, filename)
    const st = lstatOrNull(filePath)
    if (!st) continue
    if (st.isSymbolicLink()) throw new Error(`Refusing symbolic link export target file: ${filePath}`)
    if (!st.isFile()) throw new Error(`Export target path is not a regular file: ${filePath}`)
  }
}

function assertSafeShadowLogPath(shadowLogPath, vaultDir) {
  const st = lstatOrNull(shadowLogPath)
  if (st?.isSymbolicLink()) throw new Error(`Refusing symbolic link --shadow-log: ${shadowLogPath}`)
  if (st && !st.isFile()) throw new Error(`--shadow-log path is not a regular file: ${shadowLogPath}`)
  const parentDir = path.dirname(shadowLogPath)
  if (lstatOrNull(parentDir)?.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link parent directory for --shadow-log: ${parentDir}`)
  }
  if (isPathInside(resolveForCompare(shadowLogPath), resolveForCompare(vaultDir))) {
    throw new Error(`Refusing --shadow-log inside memfw vault: ${vaultDir}`)
  }
}

async function loadDeps(ioDeps, modulePath, names) {
  const supplied = ioDeps && typeof ioDeps === 'object' ? ioDeps : {}
  if (names.every((n) => typeof supplied[n] === 'function')) return supplied
  const mod = await import(modulePath)
  const merged = {}
  for (const n of names) merged[n] = supplied[n] ?? mod[n]
  return merged
}

function assertRequireFn(deps, name) {
  if (typeof deps?.[name] !== 'function') throw new Error(`Missing required dependency function: ${name}`)
}

const safeRatio = (num, den) => (Number.isFinite(num) && Number.isFinite(den) && den > 0 ? Number((num / den).toFixed(2)) : null)
const formatRatio = (ratio) => (ratio === null ? 'n/a' : `${ratio}x`)
function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`
}

function resolveSummary(exportResult, buildDreamSignalSummary, minEvents) {
  if (exportResult?.dreamSummary && typeof exportResult.dreamSummary === 'object') return exportResult.dreamSummary
  const signals = Array.isArray(exportResult?.signals) ? exportResult.signals : []
  if (typeof buildDreamSignalSummary === 'function') {
    return buildDreamSignalSummary(signals, { minIndependentThreads: minEvents })
  }
  return {
    totalSignals: signals.length,
    withheldSignals: Number(exportResult?.withheldCount) || 0,
    clusterCount: 0,
    distillReadyCount: 0,
    minIndependentThreads: minEvents,
    authority: false,
    status: 'unconfirmed',
    clusters: []
  }
}

function emitOutput(io, opts, payload, humanLines) {
  writeOut(io.stdout, opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${humanLines.join('\n')}\n`)
}

async function runStats(opts, deps, io) {
  assertRequireFn(deps, 'exportAllThreadsToBridge')
  assertNotSymlinkDir(opts.threadsDir, 'threads directory', { mustExist: true })

  const res = await deps.exportAllThreadsToBridge(opts.threadsDir, {
    persist: false,
    minIndependentThreads: opts.minEvents
  })
  const summary = resolveSummary(res, deps.buildDreamSignalSummary, opts.minEvents)
  const rawEvents = Number(res?.eventsScanned) || 0
  const turnEpisodes = Array.isArray(res?.turns) ? res.turns.length : 0
  const dreamSignals = Array.isArray(res?.signals) ? res.signals.length : Number(summary.totalSignals) || 0
  const withheldSecrets = Number(res?.withheldCount ?? summary.withheldSignals) || 0
  const clusterCount = Number(summary.clusterCount) || (Array.isArray(summary.clusters) ? summary.clusters.length : 0)
  const distillReadyCount = Number(summary.distillReadyCount) || 0
  const noiseDropped = Number(res?.noiseDropped) || 0
  const bytesRead = Number(res?.bytesRead) || 0
  const compression = {
    rawToTurns: safeRatio(rawEvents, turnEpisodes),
    rawToSignals: safeRatio(rawEvents, dreamSignals),
    rawToDistillReady: safeRatio(rawEvents, distillReadyCount),
    signalReductionPct: rawEvents > 0 ? Number((((rawEvents - dreamSignals) / rawEvents) * 100).toFixed(1)) : 0
  }
  const payload = {
    ok: res?.ok !== false, command: 'stats', authority: false, dryRun: true, persisted: false,
    threadsDir: opts.threadsDir, minEvents: opts.minEvents, threadCount: Number(res?.threadCount) || 0,
    bytesRead, rawEvents, noiseDropped, turnEpisodes, dreamSignals, withheldSecrets,
    clusterCount, distillReadyCount, compression, errors: Array.isArray(res?.errors) ? res.errors : []
  }
  const lines = [
    `Bridge Stats (dry-run, read-only): ${opts.threadsDir}`,
    `  Threads scanned:        ${payload.threadCount} (${formatBytes(bytesRead)})`,
    `  Raw events scanned:     ${rawEvents} (noise dropped: ${noiseDropped})`,
    `  Turn episodes:          ${turnEpisodes} (ratio: ${formatRatio(compression.rawToTurns)})`,
    `  High-signal dream evts: ${dreamSignals} (ratio: ${formatRatio(compression.rawToSignals)}, reduction: ${compression.signalReductionPct}%)`,
    `  Withheld secrets:       ${withheldSecrets}`,
    `  Cross-thread clusters:  ${clusterCount} (distillReady >= ${opts.minEvents} threads: ${distillReadyCount}, ratio: ${formatRatio(compression.rawToDistillReady)})`
  ]
  if (payload.errors.length > 0) lines.push(`  Errors:                 ${payload.errors.length}`)
  emitOutput(io, opts, payload, lines)
  return payload.ok ? 0 : 1
}

async function runExport(opts, deps, io) {
  assertRequireFn(deps, 'exportAllThreadsToBridge')
  if (opts.apply) assertRequireFn(deps, 'writeMemfwBridgeExportFiles')
  assertNotSymlinkDir(opts.threadsDir, 'threads directory', { mustExist: true })
  if (opts.out) assertSafeExportOutDir(opts.out)

  const res = await deps.exportAllThreadsToBridge(opts.threadsDir, {
    persist: Boolean(opts.apply),
    minIndependentThreads: opts.minEvents,
    ...(opts.thread ? { threadId: opts.thread } : {})
  })
  const summary = resolveSummary(res, deps.buildDreamSignalSummary, opts.minEvents)
  const writeResult = opts.apply
    ? await deps.writeMemfwBridgeExportFiles(opts.out, res, { minIndependentThreads: opts.minEvents })
    : null

  const counts = writeResult?.counts ?? {
    turns: Array.isArray(res?.turns) ? res.turns.length : 0,
    signals: Array.isArray(res?.signals) ? res.signals.length : Number(summary.totalSignals) || 0,
    withheldCount: Number(res?.withheldCount ?? summary.withheldSignals) || 0,
    distillReadyCount: Number(summary.distillReadyCount) || 0
  }
  const ok = res?.ok !== false && (!writeResult || writeResult.ok !== false)
  const payload = {
    ok, command: 'export', authority: false, dryRun: !opts.apply, persisted: Boolean(opts.apply),
    threadsDir: opts.threadsDir, out: opts.out, thread: opts.thread, minEvents: opts.minEvents,
    threadCount: Number(res?.threadCount) || 0, eventsScanned: Number(res?.eventsScanned) || 0,
    counts, files: writeResult?.files ?? null, errors: Array.isArray(res?.errors) ? res.errors : []
  }
  const modeLabel = opts.apply ? 'applied (0o600 + cursors updated)' : 'dry-run (no files written)'
  const lines = [
    `Bridge Export (${modeLabel}): ${opts.threadsDir}`,
    `  Output dir:    ${opts.out || '(none; dry-run)'}`,
    `  Threads:       ${payload.threadCount}${opts.thread ? ` (filter: ${opts.thread})` : ''}`,
    `  Turn episodes: ${counts.turns}`,
    `  Dream signals: ${counts.signals} (withheld: ${counts.withheldCount})`,
    `  distillReady:  ${counts.distillReadyCount} (minEvents=${opts.minEvents})`
  ]
  if (payload.files) lines.push(`  Files written: ${payload.files.turnsPath}, ${payload.files.signalsPath}, ${payload.files.clustersPath}`)
  if (payload.errors.length > 0) lines.push(`  Errors:        ${payload.errors.length}`)
  emitOutput(io, opts, payload, lines)
  return ok ? 0 : 1
}

function sanitizeShadowToken(raw, fallback) {
  const cleaned = String(raw ?? '').replace(/[\x00-\x1f/\\\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 180)
  return cleaned || fallback
}

function normalizeCandidateForShadow(candidate, index) {
  if (typeof candidate === 'string') {
    return { memoryId: `cand_${index}`, evidenceRef: `ev_${index}`, claimText: candidate, evidenceText: '', rulePolarity: 'neutral' }
  }
  const obj = candidate && typeof candidate === 'object' ? candidate : {}
  const rawEvRef = obj.evidence_ref ?? obj.evidenceRef ?? (Array.isArray(obj.evidence_refs) ? obj.evidence_refs[0] : null) ?? `ev_${index}`
  const rawPolarity = String(obj.rule_polarity ?? obj.rulePolarity ?? obj.polarity ?? 'neutral').toLowerCase()
  return {
    memoryId: sanitizeShadowToken(obj.memory_id ?? obj.memoryId ?? obj.id, `cand_${index}`),
    evidenceRef: sanitizeShadowToken(rawEvRef, `ev_${index}`),
    claimText: String(obj.claim_text ?? obj.claimText ?? obj.claim ?? obj.summary ?? obj.title ?? ''),
    evidenceText: String(obj.evidence_text ?? obj.evidenceText ?? obj.evidence ?? ''),
    rulePolarity: VALID_POLARITIES.has(rawPolarity) ? rawPolarity : 'neutral'
  }
}

async function runShadowComparisons(candidates, opts, deps) {
  assertRequireFn(deps, 'shadowCompareWithSystemOne')
  const list = Array.isArray(candidates) ? candidates : []
  const reasonCounts = {}
  let okCount = 0, agreed = 0, disagreed = 0, abstained = 0, logged = 0, overrideViolations = 0, totalLatencyMs = 0

  for (let i = 0; i < list.length; i += 1) {
    const item = normalizeCandidateForShadow(list[i], i)
    const cmp = await deps.shadowCompareWithSystemOne({
      endpoint: opts.endpoint,
      memoryId: item.memoryId,
      evidenceRef: item.evidenceRef,
      claimText: item.claimText,
      evidenceText: item.evidenceText,
      rulePolarity: item.rulePolarity,
      shadowLogPath: opts.shadowLog,
      vaultRoot: opts.vault
    })
    if (cmp?.ok !== false) okCount += 1
    if (cmp?.logged === true) logged += 1
    if (cmp?.effectivePolarity !== item.rulePolarity) overrideViolations += 1
    if (cmp?.abstained === true) abstained += 1
    else if (cmp?.modelPolarity === item.rulePolarity) agreed += 1
    else if (cmp?.modelPolarity) disagreed += 1
    const reason = String(cmp?.reason_code || 'unknown')
    reasonCounts[reason] = (reasonCounts[reason] || 0) + 1
    totalLatencyMs += Number(cmp?.latencyMs) || 0
  }

  return {
    authority: false, overridesApplied: 0, overrideViolations, endpoint: opts.endpoint,
    shadowLogPath: opts.shadowLog, compared: list.length, ok: okCount, agreed, disagreed,
    abstained, logged, avgLatencyMs: list.length > 0 ? Number((totalLatencyMs / list.length).toFixed(2)) : 0,
    reasonCounts
  }
}

async function runDream(opts, deps, io) {
  assertNotSymlinkDir(opts.vault, 'vault directory')
  if (opts.shadowSystemOne) assertSafeShadowLogPath(opts.shadowLog, opts.vault)

  if (opts.list) {
    assertRequireFn(deps, 'listMemfwDreams')
    const res = await deps.listMemfwDreams({ vaultRoot: opts.vault })
    const dreams = Array.isArray(res?.dreams) ? res.dreams : []
    const payload = {
      ok: res?.ok !== false, command: 'dream', mode: 'list', authority: false,
      vault: opts.vault, source: res?.source || 'staged_dir', dreamCount: dreams.length,
      dreams, skipped: Array.isArray(res?.skipped) ? res.skipped : [],
      errorCode: res?.errorCode ?? null, error: res?.error ?? null
    }
    const lines = [
      `Staged Dreams (${dreams.length}): ${opts.vault}`,
      ...(dreams.length ? dreams.slice(0, 20).map((d) => `  - ${d.dream_id || '(unnamed)'} (${d.created_at || 'unknown'})`) : ['  (none)'])
    ]
    if (payload.error) lines.push(`  Error: ${payload.error}`)
    emitOutput(io, opts, payload, lines)
    return payload.ok ? 0 : 1
  }

  const dryRun = !opts.apply
  const mode = opts.skills ? 'skills' : 'run'
  const fnName = opts.skills ? 'runMemfwDreamSkills' : 'runMemfwDream'
  assertRequireFn(deps, fnName)
  const callOpts = opts.skills
    ? { vaultRoot: opts.vault, dryRun, fromQueue: opts.fromQueue, ...(opts.sourceName ? { sourceName: opts.sourceName } : {}) }
    : { vaultRoot: opts.vault, dryRun, minEvents: opts.minEvents, ...(opts.focus ? { focus: opts.focus } : {}), ...(opts.sourceName ? { sourceName: opts.sourceName } : {}) }
  const res = await deps[fnName](callOpts)

  const candidates = Array.isArray(res?.candidates) ? res.candidates : []
  const shadow = opts.shadowSystemOne ? await runShadowComparisons(candidates, opts, deps) : null
  const ok = res?.ok !== false && (!shadow || shadow.overrideViolations === 0)
  const payload = {
    ok, command: 'dream', mode, authority: false, dryRun, vault: opts.vault,
    ...(mode === 'skills' ? { fromQueue: Boolean(res?.fromQueue ?? opts.fromQueue) } : {}),
    staged: Boolean(res?.staged), dreamId: res?.dreamId ?? null, candidateCount: candidates.length,
    report: res?.report ?? null, shadow, errorCode: res?.errorCode ?? null, error: res?.error ?? null
  }
  const lines = [
    `Memfw Dream (${mode}, ${dryRun ? 'dry-run' : 'apply'}): ${opts.vault}`,
    `  Status:     ${ok ? 'ok' : 'error'}${payload.dreamId ? ` (dreamId: ${payload.dreamId})` : ''}`,
    `  Candidates: ${payload.candidateCount} (staged: ${payload.staged})`
  ]
  if (shadow) {
    lines.push(`  Shadow:     compared=${shadow.compared} agreed=${shadow.agreed} disagreed=${shadow.disagreed} abstained=${shadow.abstained} logged=${shadow.logged} overrides=0 avgLatency=${shadow.avgLatencyMs}ms`)
    if (shadow.overrideViolations > 0) lines.push(`  Shadow ERROR: ${shadow.overrideViolations} override violation(s) detected`)
  }
  if (payload.error) lines.push(`  Error:      ${payload.error}`)
  emitOutput(io, opts, payload, lines)
  return ok ? 0 : 1
}

export async function runCli(argv = [], io = {}) {
  const safeIo = { stdout: io.stdout ?? process.stdout, stderr: io.stderr ?? process.stderr, deps: io.deps ?? null }
  let opts
  try {
    opts = parseArgs(argv)
  } catch (err) {
    writeOut(safeIo.stderr, `Error: ${err?.message || String(err)}\n`)
    return err instanceof CliUsageError ? err.exitCode : 2
  }
  if (opts.help) {
    writeOut(safeIo.stdout, `${USAGE_TEXT}\n`)
    return 0
  }
  try {
    if (opts.command === 'stats' || opts.command === 'export') {
      const deps = await loadDeps(safeIo.deps, '../worker/orchestrator/event-memfw-bridge.mjs', [
        'exportAllThreadsToBridge', 'writeMemfwBridgeExportFiles', 'buildDreamSignalSummary'
      ])
      return opts.command === 'stats' ? await runStats(opts, deps, safeIo) : await runExport(opts, deps, safeIo)
    }
    const deps = await loadDeps(safeIo.deps, '../worker/knowledge/memfw-dream-adapter.mjs', [
      'runMemfwDream', 'runMemfwDreamSkills', 'listMemfwDreams', 'shadowCompareWithSystemOne'
    ])
    return await runDream(opts, deps, safeIo)
  } catch (err) {
    writeOut(
      safeIo.stderr,
      opts.json
        ? `${JSON.stringify({ ok: false, command: opts.command, error: err?.message || String(err) })}\n`
        : `Error: ${err?.message || String(err)}\n`
    )
    return err instanceof CliUsageError ? err.exitCode : 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = Number.isInteger(code) ? code : 0 },
    (err) => { process.stderr.write(`Error: ${err?.message || String(err)}\n`); process.exitCode = 1 }
  )
}
