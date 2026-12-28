/**
 * worker/orchestrator/auto-memory-handoff.mjs — Automated Memory Self-Management & memfw Handoff
 *
 * Ties together the existing v17.4 3FS Event Store -> memfw bridge and v18.0 async memory
 * lifecycle queue into one safe, scheduled, self-healing handoff pipeline:
 *   1. Self-manage `~/.conductor/memory-queue.jsonl` (dedup / merge / supersede / decay preview)
 *   2. Incrementally export new thread turns & high-signal dream events (secret-redacted, taint-checked)
 *      into `~/.conductor/memfw-handoff/` (`0o700` dir / `0o600` files, symlink-safe)
 *   3. Never directly mutate the authoritative memfw vault; optional dream check stays `dryRun: true`
 *   4. Persist `status.json` atomically (`0o600`) so both Brain (`memory` op) and UI observe live state
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  checkLanceDbHealth,
  consolidateMemoryBatch,
  createLanceDbClient,
  evaluateMemoryDecay,
  getMemoryQueuePath,
  loadMemoryQueue,
  redactSecretTokens,
  runMemfwDream
} from '../knowledge/index.mjs'
import { writeFileAtomicPrivate } from './event-log-store.mjs'
import {
  exportAllThreadsToBridge,
  writeMemfwBridgeExportFiles
} from './event-memfw-bridge.mjs'

export const DEFAULT_HANDOFF_DIR = path.join(os.homedir(), '.conductor', 'memfw-handoff')
export const DEFAULT_THREADS_BASE_DIR = path.join(os.homedir(), '.conductor', 'threads')
export const DEFAULT_HANDOFF_INTERVAL_MS = 30 * 60 * 1000
export const DEFAULT_INITIAL_DELAY_MS = 60 * 1000

function safeErr(err) {
  return redactSecretTokens(String(err?.message || err || 'unknown error')).slice(0, 260)
}

function assertNotSymlinkSync(targetPath) {
  try {
    const st = fs.lstatSync(targetPath)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink path: ${targetPath}`)
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return
    throw err
  }
}

export function getMemoryHandoffStatusPath(handoffDir = DEFAULT_HANDOFF_DIR) {
  return path.join(path.resolve(handoffDir), 'status.json')
}

export function readMemoryHandoffStatus({
  handoffDir = DEFAULT_HANDOFF_DIR,
  memoryBaseDir = undefined
} = {}) {
  const statusPath = getMemoryHandoffStatusPath(handoffDir)
  let stored = null
  try {
    assertNotSymlinkSync(statusPath)
    if (fs.existsSync(statusPath)) {
      stored = JSON.parse(fs.readFileSync(statusPath, 'utf8'))
    }
  } catch (err) {
    stored = { ok: false, error: safeErr(err) }
  }

  let queuePending = 0
  let queuePath = ''
  try {
    queuePath = getMemoryQueuePath(memoryBaseDir)
    const q = loadMemoryQueue(memoryBaseDir)
    queuePending = Array.isArray(q) ? q.length : 0
  } catch {
    queuePending = 0
  }

  return {
    ok: true,
    handoffDir: path.resolve(handoffDir),
    statusPath,
    queuePath,
    queuePending,
    lastRunAt: stored?.lastRunAt ?? null,
    lastStatusOk: stored?.ok ?? null,
    lastDryRun: stored?.dryRun ?? null,
    lastSummary: stored?.summary ?? null,
    lastError: stored?.error ?? null
  }
}

function persistHandoffStatus(handoffDir, payload) {
  const resolved = path.resolve(handoffDir)
  assertNotSymlinkSync(resolved)
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 })
  const statusPath = getMemoryHandoffStatusPath(resolved)
  assertNotSymlinkSync(statusPath)
  writeFileAtomicPrivate(statusPath, `${JSON.stringify(payload, null, 2)}\n`)
  return statusPath
}

/**
 * Run one complete self-management + memfw handoff cycle.
 * Safe by default: `dryRun: true` previews without mutating queue/cursors;
 * `dreamCheck` always passes `dryRun: true` to `runMemfwDream` so the vault is never auto-promoted.
 */
export async function runAutoMemoryHandoffCycle({
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  handoffDir = DEFAULT_HANDOFF_DIR,
  memoryBaseDir = undefined,
  vaultRoot = undefined,
  dryRun = true,
  maxBatch = 25,
  dreamCheck = false,
  minIndependentThreads = 2,
  deps = {}
} = {}) {
  const startedAt = Date.now()
  const loadQueueFn = deps.loadMemoryQueue ?? loadMemoryQueue
  const consolidateFn = deps.consolidateMemoryBatch ?? consolidateMemoryBatch
  const evaluateDecayFn = deps.evaluateMemoryDecay ?? evaluateMemoryDecay
  const checkLanceFn = deps.checkLanceDbHealth ?? checkLanceDbHealth
  const makeLanceFn = deps.createLanceDbClient ?? createLanceDbClient
  const exportThreadsFn = deps.exportAllThreadsToBridge ?? exportAllThreadsToBridge
  const writeExportFn = deps.writeMemfwBridgeExportFiles ?? writeMemfwBridgeExportFiles
  const runDreamFn = deps.runMemfwDream ?? runMemfwDream

  const summary = {
    queueBefore: 0,
    queueAfter: 0,
    consolidated: 0,
    consolidationCounts: { skip: 0, merge: 0, supersede: 0, add: 0, withheld: 0, failed: 0 },
    decayCounts: { keep: 0, demote: 0, archive: 0, exempt: 0 },
    threadsScanned: 0,
    exportedTurns: 0,
    exportedSignals: 0,
    withheldCount: 0,
    distillReadyCount: 0,
    bundleWritten: false,
    dreamStatus: 'skipped',
    lancedbOnline: false
  }
  const errors = []

  // 1. Self-manage async memory queue (dedup / merge / supersede + reversible decay preview)
  let queueItems = []
  try {
    queueItems = loadQueueFn(memoryBaseDir) || []
    summary.queueBefore = queueItems.length
  } catch (err) {
    errors.push(`queue_load: ${safeErr(err)}`)
  }

  let lanceDbClient = null
  try {
    const health = await checkLanceFn()
    summary.lancedbOnline = Boolean(health?.ok)
    if (health?.ok) lanceDbClient = makeLanceFn()
  } catch {
    summary.lancedbOnline = false
  }

  if (queueItems.length > 0) {
    try {
      const cRes = await consolidateFn({
        baseDir: memoryBaseDir,
        existingMemories: [],
        lanceDbClient,
        dryRun,
        maxBatch
      })
      summary.consolidated = Number(cRes?.processed || 0)
      summary.queueAfter = Number.isFinite(Number(cRes?.remaining)) ? Number(cRes.remaining) : queueItems.length
      if (cRes?.counts) summary.consolidationCounts = { ...summary.consolidationCounts, ...cRes.counts }
    } catch (err) {
      errors.push(`consolidate: ${safeErr(err)}`)
    }
  }

  try {
    const decay = evaluateDecayFn(queueItems, { nowMs: startedAt })
    if (decay?.counts) summary.decayCounts = { ...summary.decayCounts, ...decay.counts }
  } catch (err) {
    errors.push(`decay: ${safeErr(err)}`)
  }

  // 2. Incremental sanitized export from 3FS Event Store -> ~/.conductor/memfw-handoff/
  let exportRes = null
  try {
    if (threadsBaseDir && fs.existsSync(threadsBaseDir)) {
      exportRes = await exportThreadsFn(threadsBaseDir, {
        persist: !dryRun,
        minIndependentThreads
      })
      summary.threadsScanned = Number(exportRes?.threadCount || 0)
      summary.exportedTurns = Array.isArray(exportRes?.turns) ? exportRes.turns.length : 0
      summary.exportedSignals = Array.isArray(exportRes?.signals) ? exportRes.signals.length : 0
      summary.withheldCount = Number(exportRes?.withheldCount || 0)
      summary.distillReadyCount = Number(exportRes?.dreamSummary?.distillReadyCount || 0)

      // Never overwrite existing handoff bundle with an empty incremental tick
      const hasNewData = summary.exportedTurns > 0 || summary.exportedSignals > 0
      if (!dryRun && hasNewData) {
        await writeExportFn(handoffDir, exportRes, { minIndependentThreads })
        summary.bundleWritten = true
      }
      if (Array.isArray(exportRes?.errors) && exportRes.errors.length > 0) {
        errors.push(`export_threads: ${exportRes.errors.length} thread error(s)`)
      }
    }
  } catch (err) {
    errors.push(`export: ${safeErr(err)}`)
  }

  // 3. Optional memfw dream check (ALWAYS dryRun: true, zero auto-promotion)
  if (dreamCheck && vaultRoot) {
    try {
      const dreamRes = await runDreamFn({ vaultRoot, dryRun: true })
      summary.dreamStatus = dreamRes?.ok ? 'dry_run_ok' : `dry_run_failed:${dreamRes?.errorCode || 'ERR'}`
    } catch (err) {
      summary.dreamStatus = 'error'
      errors.push(`dream: ${safeErr(err)}`)
    }
  }

  const finishedAt = Date.now()
  const ok = errors.length === 0
  const result = {
    ok,
    dryRun,
    handoffDir: path.resolve(handoffDir),
    startedAt,
    lastRunAt: finishedAt,
    durationMs: finishedAt - startedAt,
    summary,
    error: errors.length > 0 ? errors.join('; ').slice(0, 400) : null
  }

  try {
    if (!dryRun) persistHandoffStatus(handoffDir, result)
  } catch (err) {
    result.error = [result.error, `status_write: ${safeErr(err)}`].filter(Boolean).join('; ')
  }

  return result
}

/**
 * Start a gentle, non-blocking background memory self-management & memfw handoff loop.
 * Disabled cleanly when `getPolicy()?.autoMemoryHandoff === false` or scheduler is paused.
 */
export function startAutoMemoryHandoff({
  trackDisposable = () => {},
  disablePoller = false,
  intervalMs = DEFAULT_HANDOFF_INTERVAL_MS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  getPolicy = () => ({}),
  isPaused = () => false,
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  handoffDir = DEFAULT_HANDOFF_DIR,
  memoryBaseDir = undefined,
  vaultRoot = undefined,
  onCycleComplete = null
} = {}) {
  let disposed = false
  let inFlight = false
  let initTimer = null
  let intervalTimer = null

  const runTick = async ({ force = false, dryRun = false, dreamCheck = false } = {}) => {
    if (disposed || inFlight) return { ok: true, skipped: true, reason: inFlight ? 'IN_FLIGHT' : 'DISPOSED' }
    if (!force) {
      if (isPaused()) return { ok: true, skipped: true, reason: 'PAUSED' }
      const policy = getPolicy() || {}
      if (policy.autoMemoryHandoff === false) return { ok: true, skipped: true, reason: 'DISABLED' }
    }
    inFlight = true
    try {
      const res = await runAutoMemoryHandoffCycle({
        threadsBaseDir,
        handoffDir,
        memoryBaseDir,
        vaultRoot,
        dryRun,
        dreamCheck
      })
      if (typeof onCycleComplete === 'function' && !disposed) {
        try { onCycleComplete(res) } catch { /* ignore observer error */ }
      }
      return res
    } finally {
      inFlight = false
    }
  }

  if (!disablePoller) {
    initTimer = setTimeout(() => {
      initTimer = null
      if (!disposed) void runTick({ dryRun: false }).catch(() => {})
    }, initialDelayMs)
    initTimer.unref?.()

    intervalTimer = setInterval(() => {
      if (!disposed) void runTick({ dryRun: false }).catch(() => {})
    }, intervalMs)
    intervalTimer.unref?.()
  }

  const stop = () => {
    disposed = true
    if (initTimer) { clearTimeout(initTimer); initTimer = null }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null }
  }
  trackDisposable({ dispose: stop })

  return { runTick, stop }
}
