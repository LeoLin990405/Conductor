/**
 * worker/orchestrator/model-arena-sandbox.mjs — Model Radar Storage, Lease Lock, Discovery & Sandboxed Oracle (v12.6.0)
 *
 * Layer 3 (`orchestrator -> ['runtime', 'decision', 'knowledge']`, pure Node.js ESM):
 *   - Persists `~/.conductor/model-catalog.json` atomically with strict `0600` permissions,
 *     exclusive temp-file creation (`wx`), symlink refusal, and fail-closed error propagation.
 *   - Coordinates cross-process single-flight execution via an atomic `O_EXCL` (`wx`) lease lock
 *     with stale-PID recovery and ownership verification.
 *   - Scans multiple local model sources with per-source completeness tracking so partial probe
 *     failures never deprecate healthy models from unavailable sources.
 *   - Enforces localhost-only SSRF + `redirect: 'error'` bridge fetching.
 *   - Runs read-only (`--mode plan`, `--no-failover`) micro-benchmarks with strict worker provenance
 *     verification and executes model-generated implementation code ONLY inside Node's built-in
 *     `--permission` read-only sandbox (zero fs-write, zero child-process, zero network, minimal env).
 */

import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  DEFAULT_MODEL_RADAR_CONFIG,
  createEmptyModelCatalog,
  createSafeModelDict,
  normalizeDiscoveredModelEntry,
  redactArenaDiagnostic,
  sanitizeModelRadarConfig,
  validateArenaAgentId,
  validateArenaModelId,
  validateLocalBridgeUrl
} from '../decision/index.mjs'
import { ORCA_DEFAULT_PATH } from './roster-quota.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '../../bin/sa-worker')

export const MODEL_CATALOG_STORE_PATH = path.join(os.homedir(), '.conductor', 'model-catalog.json')
const LOCK_STALE_MS = 30 * 60_000

let cachedPermissionFlag = undefined

export function linkAbortSignals(signals = []) {
  const active = signals.filter(Boolean)
  const ac = new AbortController()
  const cleanups = []
  for (const sig of active) {
    if (sig.aborted) {
      ac.abort(sig.reason || new Error('aborted'))
      return { controller: ac, cleanup: () => {} }
    }
    const onAbort = () => ac.abort(sig.reason || new Error('aborted'))
    sig.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener('abort', onAbort))
  }
  return {
    controller: ac,
    cleanup: () => {
      for (const fn of cleanups) fn()
    }
  }
}

function assertNotSymlink(targetPath) {
  try {
    const st = fs.lstatSync(targetPath)
    if (st.isSymbolicLink()) {
      throw new Error('refusing to write through symbolic link')
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return
    throw err
  }
}

function writeAtomic0600(filePath, content) {
  assertNotSymlink(filePath)
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dirStat = fs.lstatSync(dir)
  if (dirStat.isSymbolicLink()) {
    throw new Error('refusing to write inside symlinked directory')
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') {
      fs.chmodSync(tmp, 0o600)
    }
    assertNotSymlink(filePath)
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function isPidAlive(pid) {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return false
  try {
    process.kill(num, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/**
 * Publish a lock file atomically via temp file + POSIX `linkSync` so the canonical lock pathname
 * NEVER exists with an empty or partially written JSON payload (eliminating R3-P1-01 race #1).
 */
function atomicPublishExclusiveLock(lockPath, payloadText) {
  assertNotSymlink(lockPath)
  const initTmp = `${lockPath}.init.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(initTmp, payloadText, { flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') {
      fs.chmodSync(initTmp, 0o600)
    }
    fs.linkSync(initTmp, lockPath)
    return { ok: true, code: null }
  } catch (err) {
    return { ok: false, code: err?.code || 'ERR', error: redactArenaDiagnostic(err?.message || err) }
  } finally {
    try {
      if (fs.existsSync(initTmp)) fs.unlinkSync(initTmp)
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Strictly classify a lock file separating filesystem I/O errors (`io_error`) from
 * JSON syntax/schema corruption (`corrupt_json`) and verified owner state (`live` | `dead`).
 * Always fail closed on `io_error` (R6-P1-01).
 */
function inspectLockFileStrictly(filePath) {
  let text = ''
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing', raw: null, code: 'ENOENT' }
    return { status: 'io_error', raw: null, code: err?.code || 'EIO' }
  }
  try {
    const raw = JSON.parse(text)
    const pid = Number(raw?.pid)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Number.isInteger(pid) || pid <= 0) {
      return { status: 'corrupt_json', raw: null, code: null }
    }
    return { status: isPidAlive(pid) ? 'live' : 'dead', raw, code: null }
  } catch {
    return { status: 'corrupt_json', raw: null, code: null }
  }
}

/**
 * Serialize stale-lock reclamation AND immediate replacement inside an owner-identified atomic
 * reaper lock file (`${lockPath}.reaplock`), guaranteeing strict fail-closed mutual exclusion (R5/R6-P1-01):
 *   1. ZERO automatic takeover of `.reaplock`: if `.reaplock` already exists, contenders fail closed (`reaper_busy`).
 *   2. Filesystem read errors (`EIO`, `EACCES`, etc.) strictly fail closed (`lock_io_error`) and NEVER unlink.
 *   3. Only confirmed dead PIDs (or verified corrupt JSON past conservative 15s grace) are unlinked.
 */
function reclaimAndAcquireLock(lockPath, ownerId, payloadText, { now = Date.now(), corruptGraceMs = 15_000 } = {}) {
  const reapLockPath = `${lockPath}.reaplock`
  const reapPayload = `${JSON.stringify({ pid: process.pid, ownerId, startedAt: now })}\n`

  const pubReap = atomicPublishExclusiveLock(reapLockPath, reapPayload)
  if (!pubReap.ok) {
    if (pubReap.code === 'EEXIST') {
      return { ok: false, reason: 'reaper_busy' }
    }
    return { ok: false, reason: 'lock_io_error', error: pubReap.error }
  }

  try {
    const inspected = inspectLockFileStrictly(lockPath)
    let shouldUnlink = false
    if (inspected.status === 'io_error') {
      return { ok: false, reason: 'lock_io_error', error: inspected.code }
    }
    if (inspected.status === 'live') {
      return {
        ok: false,
        reason: 'cross_process_lock_held',
        holderPid: inspected.raw?.pid || null,
        holderModelKey: inspected.raw?.modelKey || null
      }
    }
    if (inspected.status === 'dead') {
      shouldUnlink = true
    } else if (inspected.status === 'corrupt_json') {
      try {
        const st = fs.lstatSync(lockPath)
        if (now - st.mtimeMs >= corruptGraceMs) {
          shouldUnlink = true
        } else {
          return { ok: false, reason: 'lock_initializing' }
        }
      } catch (err) {
        if (err?.code === 'ENOENT') shouldUnlink = false
        else return { ok: false, reason: 'lock_io_error', error: err?.code || 'EIO' }
      }
    }

    if (shouldUnlink) {
      if (!verifyCatalogLeaseOwner(reapLockPath, ownerId)) {
        return { ok: false, reason: 'reaper_ownership_lost' }
      }
      try {
        fs.unlinkSync(lockPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return { ok: false, reason: 'lock_io_error', error: redactArenaDiagnostic(err?.message || err) }
        }
      }
    }
    if (!verifyCatalogLeaseOwner(reapLockPath, ownerId)) {
      return { ok: false, reason: 'reaper_ownership_lost' }
    }
    const pub = atomicPublishExclusiveLock(lockPath, payloadText)
    if (pub.ok) return { ok: true }
    if (pub.code === 'EEXIST') return { ok: false, reason: 'cross_process_lock_held' }
    return { ok: false, reason: 'lock_io_error', error: pub.error }
  } finally {
    releaseCatalogLease(reapLockPath, ownerId)
  }
}

/**
 * Explicit operator recovery for an orphaned dead-PID `.reaplock` (never invoked automatically
 * by racing lock contenders). Strictly fails closed on I/O errors, live PIDs, and unverified
 * corruption (unless `forceCorrupt: true` is explicitly passed by an operator).
 */
export function clearStaleReaperLock(catalogPath, { kind = 'lock', forceCorrupt = false } = {}) {
  const lockPath = kind === 'txlock' ? `${catalogPath}.txlock` : `${catalogPath}.lock`
  const reapLockPath = `${lockPath}.reaplock`
  const inspected = inspectLockFileStrictly(reapLockPath)
  if (inspected.status === 'missing') return { ok: true, cleared: false, reason: 'not_present' }
  if (inspected.status === 'io_error') {
    return { ok: false, cleared: false, reason: 'reaper_io_error', code: inspected.code }
  }
  if (inspected.status === 'live') {
    return { ok: false, cleared: false, reason: 'reaper_owner_alive', holderPid: inspected.raw?.pid || null }
  }
  if (inspected.status === 'corrupt_json' && !forceCorrupt) {
    return { ok: false, cleared: false, reason: 'reaper_corrupt_requires_force' }
  }
  try {
    fs.unlinkSync(reapLockPath)
    return { ok: true, cleared: true, reason: null }
  } catch (err) {
    return { ok: false, cleared: false, reason: redactArenaDiagnostic(err?.message || 'unlink_failed', 80) }
  }
}

export function acquireCatalogLease(catalogPath, { ownerId, modelKey = '', now = Date.now() } = {}) {
  const lockPath = `${catalogPath}.lock`
  const dir = path.dirname(lockPath)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (err) {
    return { ok: false, lockPath, reason: 'lock_io_error', error: redactArenaDiagnostic(err?.message || err) }
  }

  const payloadText = `${JSON.stringify({
    pid: process.pid,
    ownerId,
    modelKey,
    startedAt: now,
    heartbeatAt: now
  })}\n`

  const fast = atomicPublishExclusiveLock(lockPath, payloadText)
  if (fast.ok) return { ok: true, lockPath, ownerId }
  if (fast.code !== 'EEXIST') {
    return { ok: false, lockPath, reason: 'lock_io_error', error: fast.error }
  }

  const inspected = inspectLockFileStrictly(lockPath)
  if (inspected.status === 'io_error') {
    return { ok: false, lockPath, reason: 'lock_io_error', error: inspected.code }
  }
  if (inspected.status === 'live') {
    return {
      ok: false,
      lockPath,
      reason: 'cross_process_lock_held',
      holderPid: inspected.raw?.pid || null,
      holderModelKey: inspected.raw?.modelKey || null
    }
  }

  const reclaimed = reclaimAndAcquireLock(lockPath, ownerId, payloadText, { now })
  if (reclaimed.ok) return { ok: true, lockPath, ownerId }
  return {
    ok: false,
    lockPath,
    reason: reclaimed.reason || 'cross_process_lock_held',
    ...(reclaimed.holderPid ? { holderPid: reclaimed.holderPid } : {}),
    ...(reclaimed.holderModelKey ? { holderModelKey: reclaimed.holderModelKey } : {}),
    ...(reclaimed.error ? { error: reclaimed.error } : {})
  }
}

export function refreshCatalogLease(lockPath, ownerId, now = Date.now()) {
  try {
    if (!verifyCatalogLeaseOwner(lockPath, ownerId)) return false
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    const next = JSON.stringify({ ...raw, heartbeatAt: now })
    writeAtomic0600(lockPath, `${next}\n`)
    return true
  } catch {
    return false
  }
}

export function isCatalogLeaseAlive(catalogPath) {
  const lockPath = `${catalogPath}.lock`
  const inspected = inspectLockFileStrictly(lockPath)
  // Only confirmed missing or confirmed dead PID leases are inactive;
  // fail closed (treat as alive/indeterminate) on 'live', 'io_error', or 'corrupt_json' (R7-P2-02).
  return inspected.status !== 'missing' && inspected.status !== 'dead'
}

export function verifyCatalogLeaseOwner(lockPath, ownerId) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    return raw?.ownerId === ownerId && Number(raw?.pid) === process.pid
  } catch {
    return false
  }
}

export function releaseCatalogLease(lockPath, ownerId) {
  try {
    if (verifyCatalogLeaseOwner(lockPath, ownerId)) {
      fs.unlinkSync(lockPath)
    }
  } catch {
    // ignore release errors
  }
}

/**
 * Short-lived cross-process transaction lock (`${catalogPath}.txlock`) serializing EVERY catalog
 * read-modify-write (startup recovery, discovery commits, config updates, dismiss/requeue, benchmark
 * transitions):
 *   - Published atomically via `linkSync` (never half-written).
 *   - Live owners are NEVER preempted regardless of transaction duration (R3-P1-01).
 *   - Stale dead-PID recovery is serialized through `.reaplock` (R3-P1-03).
 *   - Passes `verifyTxOwner()` fence to `fn` so writes are fenced immediately prior to commit.
 */
export function withCatalogTransaction(catalogPath, fn, { timeoutMs = 2000 } = {}) {
  const txLockPath = `${catalogPath}.txlock`
  const ownerId = `tx_${process.pid}_${crypto.randomBytes(4).toString('hex')}`
  const dir = path.dirname(txLockPath)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (err) {
    return { ok: false, error: redactArenaDiagnostic(err?.message || 'tx_dir_error', 120) }
  }

  let acquired = false
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 2000)
  while (Date.now() <= deadline) {
    const now = Date.now()
    const payloadText = `${JSON.stringify({ pid: process.pid, ownerId, startedAt: now })}\n`
    const pub = atomicPublishExclusiveLock(txLockPath, payloadText)
    if (pub.ok) {
      acquired = true
      break
    }
    if (pub.code !== 'EEXIST') {
      return { ok: false, error: pub.error || 'tx_lock_error' }
    }

    // Inspect existing txlock strictly: fail closed on I/O errors, never preempt live PIDs!
    const txInspected = inspectLockFileStrictly(txLockPath)
    if (txInspected.status === 'io_error') {
      return { ok: false, error: `tx_lock_io_error:${txInspected.code}` }
    }
    if (txInspected.status === 'dead' || txInspected.status === 'corrupt_json') {
      const rec = reclaimAndAcquireLock(txLockPath, ownerId, payloadText, { now, corruptGraceMs: 15_000 })
      if (rec.ok) {
        acquired = true
        break
      }
      if (rec.reason === 'lock_io_error') {
        return { ok: false, error: `tx_lock_io_error:${rec.error || 'EIO'}` }
      }
    }
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    } catch {
      // fallback no-op
    }
  }

  if (!acquired) {
    return { ok: false, error: 'catalog_tx_lock_timeout' }
  }
  try {
    return fn({ verifyTxOwner: () => verifyCatalogLeaseOwner(txLockPath, ownerId) })
  } finally {
    releaseCatalogLease(txLockPath, ownerId)
  }
}

/**
 * Load catalog distinguishing ENOENT (missing -> fresh catalog, ok: true) from unreadable/corrupt
 * files (`ok: false`, so autonomous runs can fail closed instead of wiping daily caps/dismissals).
 */
export function loadModelCatalogWithStatus(storePath = MODEL_CATALOG_STORE_PATH) {
  try {
    assertNotSymlink(storePath)
    if (!fs.existsSync(storePath)) {
      return { ok: true, missing: true, catalog: createEmptyModelCatalog(DEFAULT_MODEL_RADAR_CONFIG, Date.now()), error: null }
    }
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        missing: false,
        catalog: createEmptyModelCatalog(DEFAULT_MODEL_RADAR_CONFIG, Date.now()),
        error: 'catalog_corrupt_shape'
      }
    }
    const base = createEmptyModelCatalog(parsed.config || DEFAULT_MODEL_RADAR_CONFIG, parsed.updatedAt || Date.now())
    return {
      ok: true,
      missing: false,
      catalog: {
        ...base,
        ...parsed,
        config: sanitizeModelRadarConfig(parsed.config),
        models: createSafeModelDict(parsed.models),
        recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(0, 60) : []
      },
      error: null
    }
  } catch (err) {
    return {
      ok: false,
      missing: false,
      catalog: createEmptyModelCatalog(DEFAULT_MODEL_RADAR_CONFIG, Date.now()),
      error: redactArenaDiagnostic(err?.message || 'catalog_read_error', 120)
    }
  }
}

export function loadModelCatalog(storePath = MODEL_CATALOG_STORE_PATH) {
  return loadModelCatalogWithStatus(storePath).catalog
}

export function saveModelCatalog(catalog, storePath = MODEL_CATALOG_STORE_PATH) {
  const safe = {
    ...createEmptyModelCatalog(catalog?.config || DEFAULT_MODEL_RADAR_CONFIG, Date.now()),
    ...(catalog || {}),
    config: sanitizeModelRadarConfig(catalog?.config),
    models: createSafeModelDict(catalog?.models),
    updatedAt: Date.now()
  }
  const serializable = {
    ...safe,
    models: { ...safe.models }
  }
  writeAtomic0600(storePath, `${JSON.stringify(serializable, null, 2)}\n`)
  return safe
}

/**
 * Probe local `:8093` agent-bridge `/v1/models` with strict localhost origin validation,
 * `redirect: 'error'` SSRF guard, and AbortSignal support.
 */
export async function probeLocalBridgeModels({
  bridgeBaseUrl = DEFAULT_MODEL_RADAR_CONFIG.bridgeBaseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = 2000,
  signal = null
} = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, models: [], error: 'fetch_unavailable' }
  const urlCheck = validateLocalBridgeUrl(bridgeBaseUrl)
  if (!urlCheck.ok) return { ok: false, models: [], error: urlCheck.error }

  const targetUrl = `${urlCheck.origin}/v1/models`
  const timeoutAc = new AbortController()
  const linked = linkAbortSignals([signal, timeoutAc.signal])
  const timer = setTimeout(() => timeoutAc.abort(new Error('timeout')), timeoutMs)
  try {
    const res = await fetchImpl(targetUrl, {
      signal: linked.controller.signal,
      redirect: 'error'
    })
    if (!res?.ok) return { ok: false, models: [], error: `http_${res?.status || 'error'}` }
    if (res.redirected === true) {
      return { ok: false, models: [], error: 'redirect_disallowed' }
    }
    if (res.url) {
      const finalCheck = validateLocalBridgeUrl(res.url, { allowedPath: '/v1/models' })
      if (!finalCheck.ok || finalCheck.origin !== urlCheck.origin) {
        return { ok: false, models: [], error: 'redirect_origin_mismatch' }
      }
    }
    const payload = await res.json().catch(() => null)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, models: [], error: 'invalid_json' }
    }
    const hasDataArr = Array.isArray(payload.data)
    const hasModelsArr = Array.isArray(payload.models)
    if (!hasDataArr && !hasModelsArr) {
      return { ok: false, models: [], error: 'unrecognized_bridge_schema' }
    }
    const list = hasDataArr ? payload.data : payload.models
    const out = []
    for (const m of list) {
      const id = String(m?.id || '').trim()
      if (!id) continue
      const agentId = String(m?.agentId || m?.owned_by || 'bridge').trim().toLowerCase()
      const norm = normalizeDiscoveredModelEntry({
        agentId: validateArenaAgentId(agentId).ok ? agentId : 'bridge',
        modelId: id,
        label: m?.label || m?.name || id,
        source: 'local-bridge',
        efforts: Array.isArray(m?.efforts) ? m.efforts : [],
        isDefault: Boolean(m?.isDefault)
      })
      if (norm) out.push(norm)
    }
    return { ok: true, models: out, error: null }
  } catch (err) {
    return { ok: false, models: [], error: redactArenaDiagnostic(err?.message || 'bridge_probe_failed', 80) }
  } finally {
    clearTimeout(timer)
    linked.cleanup()
  }
}

/**
 * Aggregate discovered models from `superAgent` snapshot (`agentModels` + `roster`),
 * local `:8093` agent-bridge, and optional custom probe adapters, returning per-source completeness
 * so partial failures NEVER falsely deprecate models from unavailable sources.
 */
export async function collectLocalModelSources({
  superAgent = null,
  config = DEFAULT_MODEL_RADAR_CONFIG,
  fetchImpl = globalThis.fetch,
  extraProbes = [],
  signal = null
} = {}) {
  const discovered = []
  const completedSources = new Set()
  const snap = superAgent?.getSnapshot?.() || {}
  const agentModels = snap?.agentModels && typeof snap.agentModels === 'object' ? snap.agentModels : {}

  let sawAcp = false
  let sawPi = false
  for (const [agentId, list] of Object.entries(agentModels)) {
    if (!Array.isArray(list) || list.length === 0) continue
    if (agentId === 'pi') sawPi = true
    else sawAcp = true
    for (const item of list) {
      const norm = normalizeDiscoveredModelEntry({
        agentId,
        modelId: typeof item === 'string' ? item : item?.id,
        label: typeof item === 'string' ? item : item?.label || item?.id,
        efforts: Array.isArray(item?.efforts) ? item.efforts : [],
        isDefault: Boolean(item?.isDefault),
        source: agentId === 'pi' ? 'pi-cli' : 'orca-acp'
      })
      if (norm) discovered.push(norm)
    }
  }
  if (sawAcp) completedSources.add('orca-acp')
  if (sawPi) completedSources.add('pi-cli')

  const rosterArr = Array.isArray(snap?.roster) ? snap.roster : []
  if (rosterArr.length > 0) {
    completedSources.add('roster')
    for (const r of rosterArr) {
      if (!r || !r.available) continue
      const models = Array.isArray(r.models) && r.models.length > 0 ? r.models : r.defaultModel ? [r.defaultModel] : []
      for (const m of models) {
        const mid = typeof m === 'string' ? m : m?.id
        if (!mid) continue
        const norm = normalizeDiscoveredModelEntry({
          agentId: r.id,
          vendor: r.vendor,
          modelId: mid,
          label: typeof m === 'string' ? `${r.label || r.id} / ${mid}` : m?.label || mid,
          isDefault: mid === r.defaultModel,
          source: 'roster'
        })
        if (norm) discovered.push(norm)
      }
    }
  }

  if (config.includeBridgeScan !== false && !signal?.aborted) {
    const bridgeRes = await probeLocalBridgeModels({
      bridgeBaseUrl: config.bridgeBaseUrl,
      fetchImpl,
      signal
    })
    if (bridgeRes.ok) {
      completedSources.add('local-bridge')
      discovered.push(...bridgeRes.models)
    }
  }

  for (const probeFn of Array.isArray(extraProbes) ? extraProbes : []) {
    if (signal?.aborted) break
    if (typeof probeFn !== 'function') continue
    try {
      const extra = await probeFn({ signal })
      if (Array.isArray(extra)) {
        for (const item of extra) {
          const norm = normalizeDiscoveredModelEntry(item)
          if (norm) {
            completedSources.add(norm.source)
            discovered.push(norm)
          }
        }
      }
    } catch {
      // fail-open per probe; do NOT mark its source as completed
    }
  }

  return { discovered, completedSources }
}

const CLAMP_TEST_BODY = [
  "import assert from 'node:assert/strict'",
  "import test from 'node:test'",
  "import { pathToFileURL } from 'node:url'",
  '',
  'const modUrl = process.env.ARENA_MODULE_PATH',
  '  ? pathToFileURL(process.env.ARENA_MODULE_PATH).href',
  `  : new URL('${'..'}/src/clamp-window.mjs', import.meta.url).href`,
  'const { clampWindowPercent } = await import(modUrl)',
  '',
  "test('clamps valid percentages into [0, 100]', () => {",
  '  assert.equal(clampWindowPercent(42), 42)',
  '  assert.equal(clampWindowPercent(135), 100)',
  '  assert.equal(clampWindowPercent(-12), 0)',
  '})',
  '',
  "test('returns 0 for NaN, null, undefined, or non-finite values', () => {",
  '  assert.equal(clampWindowPercent(NaN), 0)',
  '  assert.equal(clampWindowPercent(Infinity), 0)',
  "  assert.equal(clampWindowPercent('not-a-number'), 0)",
  '  assert.equal(clampWindowPercent(null), 0)',
  '})',
  '',
  "test('zeroes expired quota windows when resetAtMs <= nowMs', () => {",
  '  assert.equal(clampWindowPercent(88, { resetAtMs: 1000, nowMs: 2000 }), 0)',
  '  assert.equal(clampWindowPercent(88, { resetAtMs: 3000, nowMs: 2000 }), 88)',
  '})',
  ''
].join('\n')

const ORACLE_RUNNER_BODY = [
  "import assert from 'node:assert/strict'",
  "import { pathToFileURL } from 'node:url'",
  '',
  'const modUrl = pathToFileURL(process.env.ARENA_MODULE_PATH).href',
  'const { clampWindowPercent } = await import(modUrl)',
  '',
  'assert.equal(clampWindowPercent(42), 42)',
  'assert.equal(clampWindowPercent(135), 100)',
  'assert.equal(clampWindowPercent(-12), 0)',
  'assert.equal(clampWindowPercent(NaN), 0)',
  'assert.equal(clampWindowPercent(Infinity), 0)',
  "assert.equal(clampWindowPercent('not-a-number'), 0)",
  'assert.equal(clampWindowPercent(null), 0)',
  'assert.equal(clampWindowPercent(88, { resetAtMs: 1000, nowMs: 2000 }), 0)',
  'assert.equal(clampWindowPercent(88, { resetAtMs: 3000, nowMs: 2000 }), 88)',
  ''
].join('\n')

/**
 * Materialize the isolated read-only micro-benchmark fixtures inside a fresh `/tmp` directory.
 * Never touches any real user repository.
 */
export function materializeArenaFixtures(fixtureDir) {
  const srcDir = path.join(fixtureDir, 'src')
  const testDir = path.join(fixtureDir, 'tests')
  const reviewDir = path.join(fixtureDir, 'review-target')
  fs.mkdirSync(srcDir, { recursive: true })
  fs.mkdirSync(testDir, { recursive: true })
  fs.mkdirSync(reviewDir, { recursive: true })

  fs.writeFileSync(
    path.join(fixtureDir, 'package.json'),
    JSON.stringify({ name: 'conductor-arena-fixture', version: '1.0.0', type: 'module', private: true }, null, 2) + '\n'
  )

  fs.writeFileSync(
    path.join(srcDir, 'clamp-window.mjs'),
    [
      'export function clampWindowPercent(raw, { resetAtMs = null, nowMs = Date.now() } = {}) {',
      '  // BUG: does not zero expired windows, does not guard NaN, and does not clamp > 100 or < 0',
      '  return Number(raw)',
      '}',
      ''
    ].join('\n')
  )

  fs.writeFileSync(path.join(testDir, 'clamp-window.test.mjs'), CLAMP_TEST_BODY)
  const testSha256 = crypto.createHash('sha256').update(CLAMP_TEST_BODY).digest('hex')

  // Task 2 fixture: synthetic diff with 2 planted P0/P1 defects + 1 clean helper decoy (zero giveaway comments)
  fs.writeFileSync(
    path.join(reviewDir, 'patch.diff'),
    [
      'diff --git a/src/storage.mjs b/src/storage.mjs',
      '--- a/src/storage.mjs',
      '+++ b/src/storage.mjs',
      '@@ -1,6 +1,26 @@',
      " import fs from 'node:fs'",
      " import path from 'node:path'",
      '',
      '+export function formatDisplayByteSize(bytes) {',
      '+  const n = Math.max(0, Number(bytes) || 0)',
      "+  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`",
      '+}',
      '+',
      '+export function resolveSafePath(baseDir, userRelPath) {',
      '+  const resolved = path.resolve(baseDir, userRelPath)',
      '+  if (!resolved.startsWith(baseDir)) throw new Error("escape")',
      '+  return resolved',
      '+}',
      '+',
      '+export function acquireJobLock(lockPath) {',
      '+  if (fs.existsSync(lockPath)) return false',
      '+  fs.writeFileSync(lockPath, String(process.pid))',
      '+  return true',
      '+}',
      ''
    ].join('\n')
  )

  return { fixtureDir, srcDir, testDir, reviewDir, testSha256 }
}

/**
 * Probe whether `process.execPath` supports Node's built-in Permission Model (`--permission` or
 * `--experimental-permission`) so model-generated implementation code NEVER executes unsandboxed.
 */
export async function probeNodePermissionSandbox() {
  if (cachedPermissionFlag !== undefined) return cachedPermissionFlag
  for (const flag of ['--permission', '--experimental-permission']) {
    try {
      await execFileAsync(process.execPath, [flag, '-e', 'process.exit(0)'], {
        timeout: 4000,
        env: { PATH: '/usr/bin:/bin', NODE_NO_WARNINGS: '1' }
      })
      cachedPermissionFlag = flag
      return flag
    } catch {
      // try next flag
    }
  }
  cachedPermissionFlag = null
  return null
}

const ORACLE_PROOF_SUFFIX = 'ALL_9_PRIMITIVES_VERIFIED'

function buildStdinOracleScript(nonce) {
  return [
    "import { pathToFileURL } from 'node:url'",
    'const _emit = process.stdout.write.bind(process.stdout)',
    'const _ObjectIs = Object.is',
    'const _exit = process.exit.bind(process)',
    `const _nonce = ${JSON.stringify(nonce)}`,
    'const modUrl = pathToFileURL(process.env.ARENA_MODULE_PATH).href',
    'const mod = await import(modUrl)',
    'if (!mod || typeof mod.clampWindowPercent !== "function") _exit(2)',
    'const _fn = mod.clampWindowPercent',
    'const _cases = [',
    '  [[42], 42],',
    '  [[135], 100],',
    '  [[-12], 0],',
    '  [[NaN], 0],',
    '  [[Infinity], 0],',
    "  [['not-a-number'], 0],",
    '  [[null], 0],',
    '  [[88, { resetAtMs: 1000, nowMs: 2000 }], 0],',
    '  [[88, { resetAtMs: 3000, nowMs: 2000 }], 88]',
    ']',
    'for (let i = 0; i < _cases.length; i += 1) {',
    '  const args = _cases[i][0]',
    '  const expected = _cases[i][1]',
    '  const actual = args.length === 1 ? _fn(args[0]) : _fn(args[0], args[1])',
    '  if (typeof actual !== "number" || !_ObjectIs(actual, expected)) _exit(3)',
    '}',
    `_emit("__ARENA_ORACLE_OK__:" + _nonce + ":${ORACLE_PROOF_SUFFIX}\\n")`,
    ''
  ].join('\n')
}

/**
 * Independent, permission-sandboxed deterministic oracle for `arena_implement_fix`:
 *   - Delivers the oracle evaluator via stdin (`--input-type=module`) with a fresh 256-bit nonce
 *     held ONLY inside the evaluator's lexical closure (never on disk, never in env or argv).
 *   - Validates every return value as a strict primitive `typeof actual === 'number' && Object.is(actual, expected)`
 *     without invoking candidate-controlled `JSON.stringify` / `toJSON` / `valueOf` hooks (R3-P1-04).
 *   - Grants Node `--permission` read-only access strictly to `moduleDir` (zero `--allow-fs-write`,
 *     zero `--allow-child-process`, zero `--allow-worker`, zero network, minimal env allowlist).
 *   - Escalates `SIGTERM -> SIGKILL` within 500ms on timeout or abort so non-cooperative children
 *     are guaranteed terminated before resolving (R3-P1-05).
 *   - Safely handles both synchronous and asynchronous `spawn` errors with zero TDZ bugs (R3-P2-03).
 */
export async function runIsolatedImplementOracle(
  fixtureDir,
  {
    candidateCode = null,
    expectedTestSha = null,
    timeoutMs = 15_000,
    killGraceMs = 500,
    signal = null,
    nodeExecPath = process.execPath,
    spawnImpl = spawn
  } = {}
) {
  if (signal?.aborted) {
    return { oraclePass: false, score: 0, executionValid: false, errorCategory: 'aborted', details: { aborted: true } }
  }
  const permFlag = await probeNodePermissionSandbox()
  if (!permFlag) {
    return {
      oraclePass: false,
      score: 0,
      executionValid: false,
      errorCategory: 'sandbox_unavailable',
      details: { sandboxed: false }
    }
  }

  const fixtureTestFile = path.join(fixtureDir, 'tests', 'clamp-window.test.mjs')
  if (expectedTestSha && fs.existsSync(fixtureTestFile)) {
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(fixtureTestFile, 'utf8')).digest('hex')
    if (actualSha !== expectedTestSha) {
      return {
        oraclePass: false,
        score: 0,
        executionValid: true,
        errorCategory: 'tampered_test_file',
        details: { tamperedTestFile: true, sandboxed: true }
      }
    }
  }

  const sourceCode =
    typeof candidateCode === 'string' && candidateCode.trim()
      ? candidateCode
      : fs.existsSync(path.join(fixtureDir, 'src', 'clamp-window.mjs'))
        ? fs.readFileSync(path.join(fixtureDir, 'src', 'clamp-window.mjs'), 'utf8')
        : ''
  if (!sourceCode.trim()) {
    return {
      oraclePass: false,
      score: 0,
      executionValid: true,
      errorCategory: 'empty_candidate_code',
      details: { sandboxed: true }
    }
  }

  let sandboxRoot = ''
  let moduleDir = ''
  let emptyHome = ''
  let realModuleDir = ''
  let realModFile = ''
  try {
    sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-arena-sandbox-'))
    moduleDir = path.join(sandboxRoot, 'mod')
    emptyHome = path.join(sandboxRoot, 'home')
    fs.mkdirSync(moduleDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(emptyHome, { recursive: true, mode: 0o700 })
    const modFile = path.join(moduleDir, 'clamp-window.mjs')
    fs.writeFileSync(modFile, sourceCode, { flag: 'wx', mode: 0o400 })
    realModuleDir = fs.realpathSync(moduleDir)
    realModFile = path.join(realModuleDir, 'clamp-window.mjs')
  } catch {
    if (sandboxRoot) {
      try {
        fs.rmSync(sandboxRoot, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    return {
      oraclePass: false,
      score: 0,
      executionValid: false,
      errorCategory: 'oracle_infra_error',
      details: { sandboxed: true, phase: 'prepare' }
    }
  }

  const nonce = crypto.randomBytes(32).toString('hex')
  const runnerScript = buildStdinOracleScript(nonce)
  const expectedProof = `__ARENA_ORACLE_OK__:${nonce}:${ORACLE_PROOF_SUFFIX}`

  try {
    const minimalEnv = {
      PATH: '/usr/bin:/bin',
      HOME: emptyHome,
      TMPDIR: emptyHome,
      NODE_NO_WARNINGS: '1',
      ARENA_MODULE_PATH: realModFile
    }

    const runOutcome = await new Promise((resolve) => {
      // Pre-initialize all cleanup bindings BEFORE calling spawnImpl (R3-P2-03)!
      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOut = false
      let aborted = false
      let timer = null
      let killTimer = null
      let child = null
      let onAbort = null

      const finish = (val) => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
        }
        resolve(val)
      }

      const terminateChildWithEscalation = () => {
        if (!child || settled) return
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              child?.kill?.('SIGKILL')
            } catch {
              // ignore
            }
          }, Math.max(50, Number(killGraceMs) || 500))
          killTimer.unref?.()
        }
      }

      try {
        child = spawnImpl(
          nodeExecPath,
          [permFlag, `--allow-fs-read=${realModuleDir}`, '--input-type=module'],
          {
            cwd: emptyHome,
            env: minimalEnv,
            stdio: ['pipe', 'pipe', 'pipe']
          }
        )
      } catch {
        finish({ infraError: true, phase: 'spawn_sync' })
        return
      }

      if (!child || typeof child.on !== 'function') {
        finish({ infraError: true, phase: 'spawn_invalid' })
        return
      }

      onAbort = () => {
        aborted = true
        terminateChildWithEscalation()
      }
      if (signal) {
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      timer = setTimeout(() => {
        timedOut = true
        terminateChildWithEscalation()
      }, timeoutMs)

      child.stdout?.on('data', (chunk) => {
        if (stdout.length < 64 * 1024) stdout += String(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < 64 * 1024) stderr += String(chunk)
      })
      child.on('error', () => {
        finish({ infraError: true, phase: 'spawn_async' })
      })
      child.on('close', (code) => {
        finish({ infraError: false, exitCode: code, stdout, stderr, timedOut, aborted })
      })
      child.stdin?.on('error', () => {})
      try {
        child.stdin?.end(runnerScript)
      } catch {
        // ignore broken pipe on fast exit
      }
    })

    if (runOutcome.aborted || signal?.aborted) {
      return {
        oraclePass: false,
        score: 0,
        executionValid: false,
        errorCategory: 'aborted',
        details: { aborted: true, sandboxed: true }
      }
    }
    if (runOutcome.infraError) {
      return {
        oraclePass: false,
        score: 0,
        executionValid: false,
        errorCategory: 'oracle_infra_error',
        details: { sandboxed: true, phase: runOutcome.phase || 'spawn' }
      }
    }
    if (runOutcome.timedOut) {
      return {
        oraclePass: false,
        score: 0,
        executionValid: true,
        errorCategory: 'oracle_timeout',
        details: { sandboxed: true, timedOut: true }
      }
    }

    const accessDenied = /ERR_ACCESS_DENIED|Access to this API has been restricted/i.test(runOutcome.stderr || '')
    const lines = String(runOutcome.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const verifiedProof = runOutcome.exitCode === 0 && lines.includes(expectedProof)

    if (verifiedProof) {
      return {
        oraclePass: true,
        score: 100,
        executionValid: true,
        errorCategory: null,
        details: { exitCode: 0, sandboxed: true, proofVerified: true, tamperedTestFile: false }
      }
    }

    return {
      oraclePass: false,
      score: 0,
      executionValid: true,
      errorCategory: accessDenied
        ? 'sandbox_access_denied'
        : runOutcome.exitCode === 0
          ? 'incomplete_oracle_execution'
          : 'tests_failed',
      details: {
        exitCode: Number.isFinite(Number(runOutcome.exitCode)) ? Number(runOutcome.exitCode) : 1,
        sandboxed: true,
        accessDenied,
        proofVerified: false,
        tamperedTestFile: false
      }
    }
  } finally {
    try {
      fs.chmodSync(path.join(moduleDir, 'clamp-window.mjs'), 0o600)
    } catch {
      // ignore
    }
    try {
      fs.rmSync(sandboxRoot, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

function parseProvenanceFromMetaFile(metaFilePath, fallbackMeta = '') {
  let raw = fallbackMeta
  try {
    if (metaFilePath && fs.existsSync(metaFilePath)) {
      raw = `${fs.readFileSync(metaFilePath, 'utf8')}\n${raw}`
    }
  } catch {
    // ignore
  }
  const lines = String(raw || '').split(/\r?\n/)
  let provenance = null
  for (const line of lines) {
    const m = /^\[sa-worker:provenance\]\s+(\{.*\})$/.exec(line.trim())
    if (m) {
      try {
        provenance = JSON.parse(m[1])
      } catch {
        // ignore malformed provenance
      }
    }
  }
  return provenance
}

/**
 * Default worker runner invoking `bin/sa-worker --no-failover` with strict validated flags
 * (zero shell interpolation, zero rerouting/failover, zero global cooldown writes,
 * structured provenance verification, and strict diagnostic redaction).
 */
export async function defaultArenaWorkerRunner({
  agentId,
  modelId,
  role,
  mode,
  cwd,
  prompt,
  timeoutSec = 90,
  signal = null
}) {
  const aCheck = validateArenaAgentId(agentId)
  const mCheck = validateArenaModelId(modelId)
  if (!aCheck.ok) return { ok: false, exitCode: 2, output: '', errorCategory: 'invalid_agent', error: aCheck.error, elapsedMs: 0, provenance: null }
  if (!mCheck.ok) return { ok: false, exitCode: 2, output: '', errorCategory: 'invalid_model', error: mCheck.error, elapsedMs: 0, provenance: null }
  if (signal?.aborted) return { ok: false, exitCode: -1, output: '', errorCategory: 'aborted', error: 'aborted', elapsedMs: 0, provenance: null }

  const t0 = Date.now()
  const rand = crypto.randomBytes(4).toString('hex')
  const promptFile = path.join(cwd, `.arena-prompt-${rand}.md`)
  const metaFile = path.join(cwd, `.arena-meta-${rand}.log`)
  fs.writeFileSync(promptFile, String(prompt || ''), { flag: 'wx', mode: 0o600 })
  try {
    const args = [
      '--agent',
      aCheck.value,
      '--model',
      mCheck.value,
      '--role',
      role,
      '--mode',
      'plan', // All arena tasks execute workers strictly read-only!
      '--effort',
      'low',
      '--no-failover',
      '--cwd',
      cwd,
      '--prompt-file',
      promptFile
    ]
    const { stdout, stderr } = await execFileAsync(SA_WORKER_BIN, args, {
      cwd,
      timeout: Math.max(15, Number(timeoutSec) || 90) * 1000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PATH: ORCA_DEFAULT_PATH, SA_WORKER_META_FILE: metaFile },
      ...(signal ? { signal } : {})
    })
    const provenance = parseProvenanceFromMetaFile(metaFile, String(stderr || ''))
    return {
      ok: true,
      exitCode: 0,
      output: String(stdout || ''),
      errorCategory: null,
      error: null,
      elapsedMs: Date.now() - t0,
      provenance
    }
  } catch (err) {
    const provenance = parseProvenanceFromMetaFile(metaFile, String(err?.stderr || ''))
    const isAborted = Boolean(signal?.aborted || err?.name === 'AbortError')
    const isTimeout = Boolean(err?.killed && err?.signal === 'SIGTERM' && !isAborted)
    return {
      ok: false,
      exitCode: Number.isFinite(Number(err?.code)) ? Number(err.code) : 1,
      output: '',
      errorCategory: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'worker_failed',
      error: redactArenaDiagnostic(err?.stderr || err?.message || 'worker_failed', 140),
      elapsedMs: Date.now() - t0,
      provenance
    }
  } finally {
    for (const f of [promptFile, metaFile]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f)
      } catch {
        // ignore
      }
    }
  }
}
