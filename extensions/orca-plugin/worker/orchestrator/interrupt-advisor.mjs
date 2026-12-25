/**
 * orchestrator/interrupt-advisor.mjs — Recoverable `interrupt_id` HITL Store & Mid-Run Advisor (Conductor v12.2).
 *
 * Design invariants:
 * - Zero runtime npm dependencies; pure Node.js 20+ ESM.
 * - Cross-domain imports exclusively through `../knowledge/index.mjs` barrel.
 * - Persisted per thread at `<threadsBaseDir>/<safeThreadId>/interrupts.json`
 *   using atomic write-tmp-rename with `0600` permissions, capped at 100 records.
 * - Strict `threadId` path-traversal validation and server-authoritative `int_<10hex>` IDs.
 * - Idempotent resolution (duplicate resolves never overwrite the original resolution).
 * - Deterministic offline advisor fallback with Session Blackboard L1 context awareness.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_ADVISOR_CONFIDENCE_THRESHOLD,
  DEFAULT_INTERRUPT_TTL_MS,
  consultAdvisor,
  normalizeOptions,
  redactInterruptText,
  registerInterruptRecordCreator,
  resolveThreadsBaseDir,
  sanitizeResumePayload,
  validateInterruptThreadId
} from './advisor-consultation.mjs'
import { writeFileAtomicPrivate } from './event-log-store.mjs'

export {
  DEFAULT_ADVISOR_CONFIDENCE_THRESHOLD,
  DEFAULT_INTERRUPT_TTL_MS,
  consultAdvisor,
  redactInterruptText,
  sanitizeResumePayload,
  validateInterruptThreadId
}

export const MAX_INTERRUPT_RECORDS = 100
export const INTERRUPT_ID_RE = /^int_[0-9a-f]{10}$/
export const INTERRUPT_STATUSES = Object.freeze(['pending', 'resolved', 'expired'])
export const INTERRUPT_RESOLVER_SOURCES = Object.freeze(['rpc_caller', 'cli_caller', 'direct'])

const LOCK_STALE_MS = 15_000
const LOCK_TIMEOUT_MS = 5_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const resolverSourceContext = new AsyncLocalStorage()

function normalizeResolverSource(source) {
  const s = String(source || '').trim()
  return INTERRUPT_RESOLVER_SOURCES.includes(s) ? s : null
}

export function withInterruptResolverSource(source, fn) {
  const clean = normalizeResolverSource(source) || 'direct'
  return resolverSourceContext.run(clean, fn)
}

function normalizeNowMs(nowMs) {
  const n = Number(nowMs)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now()
}

function sleepSyncMs(ms) {
  const wait = Math.max(1, Math.min(200, Math.floor(Number(ms) || 1)))
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, wait)
  } catch {
    const end = Date.now() + wait
    while (Date.now() < end) {
      // bounded fallback spin
    }
  }
}

function isProcessDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    // Only treat as demonstrably dead on ESRCH; EPERM means the process is alive under another user
    return Boolean(err && err.code === 'ESRCH')
  }
}

function isLockStale(lockPath, staleMs, _hooks = null) {
  let stat
  try {
    stat = fs.statSync(lockPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { stale: false, vanished: true }
    }
    return { stale: false, vanished: false }
  }

  if (_hooks?.onAfterStat) {
    _hooks.onAfterStat(lockPath, stat)
  }

  let raw
  try {
    raw = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { stale: false, vanished: true }
    }
    return { stale: false, vanished: false }
  }

  const trimmed = raw.trim()
  const ageMs = Date.now() - stat.mtimeMs
  const observed = {
    ino: stat.ino,
    token: null,
    pid: null,
    raw: trimmed,
    corrupt: false
  }

  if (!trimmed) {
    // Empty file may be mid-write by a live owner; only stale if age exceeds staleMs
    if (ageMs > staleMs) {
      return { stale: true, vanished: false, reason: 'corrupt_old', observed: { ...observed, corrupt: true } }
    }
    return { stale: false, vanished: false }
  }

  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Unparseable/corrupt lock file: only stale if mtime age exceeds staleMs
    if (ageMs > staleMs) {
      return { stale: true, vanished: false, reason: 'corrupt_old', observed: { ...observed, corrupt: true } }
    }
    return { stale: false, vanished: false }
  }

  const ownerPid = Number(parsed?.pid)
  const token = typeof parsed?.token === 'string' && parsed.token.length > 0 ? parsed.token : null
  observed.token = token

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isInteger(ownerPid) && ownerPid > 0) {
    observed.pid = ownerPid
    // NEVER reclaim a lock solely because of age when the owner PID is still alive
    if (isProcessDead(ownerPid)) {
      return { stale: true, vanished: false, reason: 'dead_pid', observed }
    }
    return { stale: false, vanished: false }
  }

  // Parsed JSON without a valid positive integer PID -> corrupt; only stale if age exceeds staleMs
  if (ageMs > staleMs) {
    return { stale: true, vanished: false, reason: 'corrupt_old', observed: { ...observed, corrupt: true } }
  }
  return { stale: false, vanished: false }
}

function releaseLockFile(filePath, expectedToken, expectedIno = null) {
  try {
    const stat = fs.statSync(filePath)
    if (expectedIno !== null && stat.ino !== expectedIno) return
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    const parsed = JSON.parse(raw)
    if (parsed?.token === expectedToken) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // already removed or inaccessible
  }
}

function tryAcquireReclaimGuard(reclaimPath, guardToken, staleMs) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(reclaimPath, 'wx', 0o600)
      let ino = null
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: guardToken })}\n`,
          null,
          'utf8'
        )
        ino = fs.fstatSync(fd).ino
      } finally {
        fs.closeSync(fd)
      }
      return { acquired: true, ino }
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return { acquired: false, ino: null }
      }
      const guardStatus = isLockStale(reclaimPath, staleMs)
      if (guardStatus.vanished) {
        continue
      }
      if (guardStatus.stale) {
        try {
          const curStat = fs.statSync(reclaimPath)
          const curRaw = fs.readFileSync(reclaimPath, 'utf8').trim()
          if (curStat.ino === guardStatus.observed.ino && curRaw === guardStatus.observed.raw) {
            fs.unlinkSync(reclaimPath)
          }
        } catch {
          // vanished or replaced concurrently
        }
        continue
      }
      return { acquired: false, ino: null }
    }
  }
  return { acquired: false, ino: null }
}

function reclaimStaleLock(lockPath, observed, staleMs, _hooks = null) {
  const reclaimPath = `${lockPath}.reclaim`
  const guardToken = `reclaim:${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
  const guard = tryAcquireReclaimGuard(reclaimPath, guardToken, staleMs)
  if (!guard.acquired) {
    return { reclaimed: false, vanished: false }
  }

  try {
    if (_hooks?.onBeforeReclaimVerify) {
      _hooks.onBeforeReclaimVerify(lockPath, observed)
    }

    let currentStat
    let currentRaw
    try {
      currentStat = fs.statSync(lockPath)
      currentRaw = fs.readFileSync(lockPath, 'utf8').trim()
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { reclaimed: false, vanished: true }
      }
      return { reclaimed: false, vanished: false }
    }

    // Verify inode still matches observed stale lock
    if (Number.isFinite(observed.ino) && currentStat.ino !== observed.ino) {
      return { reclaimed: false, vanished: false }
    }

    if (observed.corrupt) {
      if (currentRaw !== observed.raw) {
        return { reclaimed: false, vanished: false }
      }
      if (Date.now() - currentStat.mtimeMs <= staleMs) {
        return { reclaimed: false, vanished: false }
      }
    } else {
      let currentParsed
      try {
        currentParsed = JSON.parse(currentRaw)
      } catch {
        return { reclaimed: false, vanished: false }
      }
      const currentToken =
        typeof currentParsed?.token === 'string' && currentParsed.token.length > 0 ? currentParsed.token : null
      const currentPid = Number(currentParsed?.pid)

      // Verify observed token (or raw content for legacy tokenless lock) still matches
      if (observed.token !== null) {
        if (currentToken !== observed.token) {
          return { reclaimed: false, vanished: false }
        }
      } else if (currentToken !== null || currentRaw !== observed.raw) {
        return { reclaimed: false, vanished: false }
      }

      // Re-verify owner PID matches and is still demonstrably dead
      if (!Number.isInteger(currentPid) || currentPid !== observed.pid || !isProcessDead(currentPid)) {
        return { reclaimed: false, vanished: false }
      }
    }

    try {
      fs.unlinkSync(lockPath)
      return { reclaimed: true, vanished: false }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { reclaimed: false, vanished: true }
      }
      return { reclaimed: false, vanished: false }
    }
  } finally {
    releaseLockFile(reclaimPath, guardToken, guard.ino)
  }
}

export function withInterruptStoreLock(
  storePath,
  fn,
  { staleMs = LOCK_STALE_MS, staleLockMs, timeoutMs = LOCK_TIMEOUT_MS, _hooks = null } = {}
) {
  const dir = path.dirname(storePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lockPath = `${storePath}.lock`
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
  const effectiveStaleMs =
    Number.isFinite(Number(staleLockMs)) && Number(staleLockMs) > 0
      ? Number(staleLockMs)
      : Number.isFinite(Number(staleMs)) && Number(staleMs) > 0
        ? Number(staleMs)
        : LOCK_STALE_MS
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || LOCK_TIMEOUT_MS)

  let acquired = false
  let acquiredIno = null
  let attempt = 0
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })}\n`,
          null,
          'utf8'
        )
        acquiredIno = fs.fstatSync(fd).ino
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err
      }
      if (_hooks?.onAfterEexist) {
        _hooks.onAfterEexist(lockPath)
      }
      const status = isLockStale(lockPath, effectiveStaleMs, _hooks)
      if (_hooks?.onAfterInspect) {
        _hooks.onAfterInspect(lockPath, status)
      }
      if (status.vanished) {
        // Lock disappeared cleanly; NEVER unlink — retry exclusive creation directly
        if (Date.now() < deadline) {
          continue
        }
      } else if (status.stale) {
        const reclaimed = reclaimStaleLock(lockPath, status.observed, effectiveStaleMs, _hooks)
        if ((reclaimed.reclaimed || reclaimed.vanished) && Date.now() < deadline) {
          continue
        }
      }
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`Timed out acquiring interrupt store lock: ${lockPath}`)
        timeoutErr.code = 'INTERRUPT_STORE_LOCK_TIMEOUT'
        throw timeoutErr
      }
      attempt += 1
      const backoff = Math.min(25, 4 + attempt * 2) + crypto.randomInt(0, 5)
      sleepSyncMs(backoff)
    }
  }

  try {
    return fn()
  } finally {
    releaseLockFile(lockPath, token, acquiredIno)
  }
}

export function getInterruptsPath(threadId, threadsBaseDir) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    throw new Error(v.error)
  }
  const base = resolveThreadsBaseDir(threadsBaseDir)
  const threadDir = path.resolve(base, v.threadId)
  if (!threadDir.startsWith(base + path.sep)) {
    throw new Error('Invalid threadId: resolved path escapes threadsBaseDir')
  }
  return path.join(threadDir, 'interrupts.json')
}

function makeInterruptStoreError(code, message, cause = null) {
  const err = new Error(message)
  err.code = code
  if (cause) err.cause = cause
  return err
}

function isPositiveFiniteNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0
}

function readInterruptStore(filePath, expectedThreadId) {
  const empty = {
    version: 1,
    threadId: expectedThreadId,
    updatedAt: null,
    interrupts: []
  }

  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { store: empty, filePath, existed: false }
    }
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_READ_ERROR',
      `Failed to read interrupt store (${filePath}): ${err?.message || String(err)}`,
      err
    )
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Corrupt interrupt store JSON (${filePath}): refusing destructive overwrite`,
      err
    )
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.interrupts)) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Invalid interrupt store schema (${filePath}): expected object with interrupts array`
    )
  }

  if (parsed.version !== 1) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Missing or unsupported interrupt store version (${String(parsed.version)}) in ${filePath}`
    )
  }

  if (typeof parsed.threadId !== 'string' || parsed.threadId !== expectedThreadId) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Missing or mismatched interrupt store threadId (${String(parsed.threadId)} !== ${expectedThreadId}) in ${filePath}`
    )
  }

  const seenIds = new Set()
  for (let i = 0; i < parsed.interrupts.length; i += 1) {
    const rec = parsed.interrupts[i]
    if (
      !rec ||
      typeof rec !== 'object' ||
      Array.isArray(rec) ||
      typeof rec.id !== 'string' ||
      !INTERRUPT_ID_RE.test(rec.id)
    ) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Invalid interrupt record at index ${i} in ${filePath}: refusing destructive overwrite`
      )
    }

    if (seenIds.has(rec.id)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Duplicate interrupt record id (${rec.id}) at index ${i} in ${filePath}`
      )
    }
    seenIds.add(rec.id)

    if (typeof rec.status !== 'string' || !INTERRUPT_STATUSES.includes(rec.status)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Invalid interrupt status (${String(rec.status)}) for ${rec.id} in ${filePath}`
      )
    }

    if (typeof rec.threadId !== 'string' || rec.threadId !== expectedThreadId) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or mismatched interrupt record threadId (${String(rec.threadId)} !== ${expectedThreadId}) for ${rec.id} in ${filePath}`
      )
    }

    if (typeof rec.question !== 'string' || !rec.question.trim()) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or invalid question for ${rec.id} in ${filePath}`
      )
    }

    if (!Array.isArray(rec.options) || !rec.options.every((opt) => typeof opt === 'string')) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or invalid options array for ${rec.id} in ${filePath}`
      )
    }

    if (!isPositiveFiniteNumber(rec.createdAt)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or invalid createdAt for ${rec.id} in ${filePath}`
      )
    }

    if (rec.status === 'resolved' && !isPositiveFiniteNumber(rec.resolvedAt)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Resolved interrupt ${rec.id} missing finite resolvedAt in ${filePath}`
      )
    }

    if (
      rec.status === 'expired' &&
      !isPositiveFiniteNumber(rec.expiresAt) &&
      !isPositiveFiniteNumber(rec.expiredAt)
    ) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Expired interrupt ${rec.id} missing finite expiresAt/expiredAt in ${filePath}`
      )
    }

    if (
      rec.status === 'pending' &&
      rec.expiresAt !== undefined &&
      rec.expiresAt !== null &&
      !isPositiveFiniteNumber(rec.expiresAt)
    ) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Pending interrupt ${rec.id} has invalid expiresAt in ${filePath}`
      )
    }
  }

  return {
    store: {
      version: 1,
      threadId: expectedThreadId,
      updatedAt: parsed.updatedAt || null,
      interrupts: parsed.interrupts
    },
    filePath,
    existed: true
  }
}

function capInterruptRecords(records, protectedId = null) {
  if (records.length <= MAX_INTERRUPT_RECORDS) return records
  const rank = (rec) => {
    if (protectedId && rec.id === protectedId) return 99
    if (rec.status === 'expired') return 0
    if (rec.status === 'resolved') return 1
    return 2
  }
  const indexed = records.map((rec, idx) => ({
    rec,
    idx,
    rank: rank(rec),
    createdAt: Number(rec.createdAt || 0)
  }))
  indexed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.idx - b.idx
  })
  const dropCount = records.length - MAX_INTERRUPT_RECORDS
  const dropIndices = new Set(indexed.slice(0, dropCount).map((x) => x.idx))
  return records.filter((_, idx) => !dropIndices.has(idx))
}

function writeInterruptStore(filePath, threadId, interrupts, nowMs) {
  const payload = {
    version: 1,
    threadId,
    updatedAt: new Date(nowMs).toISOString(),
    interrupts
  }
  writeFileAtomicPrivate(filePath, `${JSON.stringify(payload, null, 2)}\n`, { dirMode: 0o700 })
}

function generateInterruptId(existingIds) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `int_${crypto.randomBytes(5).toString('hex')}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `int_${crypto.randomBytes(5).toString('hex')}`
}

function applyExpirationPass(interrupts, nowMs) {
  let changed = false
  const next = interrupts.map((rec) => {
    if (rec.status === 'pending' && Number.isFinite(Number(rec.expiresAt)) && nowMs > Number(rec.expiresAt)) {
      changed = true
      return { ...rec, status: 'expired' }
    }
    return rec
  })
  return { interrupts: next, changed }
}

/**
 * Create and atomically persist a recoverable `interrupt_id` HITL record (`0600`).
 */
export function createInterruptRecord({
  threadId,
  threadsBaseDir,
  jobId = null,
  turnId = null,
  kind = 'ambiguity',
  question,
  options = [],
  context = '',
  resumePayload = null,
  ttlMs = DEFAULT_INTERRUPT_TTL_MS,
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error }
  }
  const cleanQuestion = redactInterruptText(String(question ?? '').trim()).slice(0, 2000)
  if (!cleanQuestion) {
    return { ok: false, error: 'Interrupt question must be non-empty' }
  }

  const now = normalizeNowMs(nowMs)
  const parsedTtl = Number(ttlMs)
  const effectiveTtlMs = Number.isFinite(parsedTtl) && parsedTtl > 0 ? Math.floor(parsedTtl) : DEFAULT_INTERRUPT_TTL_MS
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const sanitizedPayload = sanitizeResumePayload(resumePayload)

  return withInterruptStoreLock(filePath, () => {
    const { store } = readInterruptStore(filePath, v.threadId)
    const existingIds = new Set(store.interrupts.map((r) => r.id))
    const id = generateInterruptId(existingIds)

    const interrupt = {
      id,
      threadId: v.threadId,
      jobId: jobId ? String(jobId).trim().slice(0, 128) : null,
      turnId: turnId ? String(turnId).trim().slice(0, 128) : null,
      kind: String(kind || 'ambiguity').trim().slice(0, 64) || 'ambiguity',
      status: 'pending',
      question: cleanQuestion,
      options: normalizeOptions(options),
      context: redactInterruptText(String(context ?? '').trim()).slice(0, 4000),
      resumePayload: sanitizedPayload,
      createdAt: now,
      expiresAt: now + effectiveTtlMs,
      resolvedAt: null,
      resolution: null,
      resolvedBy: null,
      resolvedBySource: null,
      note: ''
    }

    const nextInterrupts = capInterruptRecords([...store.interrupts, interrupt], id)
    writeInterruptStore(filePath, v.threadId, nextInterrupts, now)

    return {
      ok: true,
      interrupt,
      path: filePath
    }
  })
}

/**
 * Resolve a pending `interrupt_id` idempotently, returning its stored `resumePayload`.
 */
export function resolveInterruptRecord({
  threadId,
  threadsBaseDir,
  interruptId,
  answer,
  resolvedBy = 'human',
  resolvedBySource = null,
  note = '',
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error }
  }
  const cleanId = String(interruptId ?? '').trim()
  if (!INTERRUPT_ID_RE.test(cleanId)) {
    return { ok: false, error: 'Invalid interruptId format (expected int_<10hex>)' }
  }

  const now = normalizeNowMs(nowMs)
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const cleanSource =
    normalizeResolverSource(resolvedBySource) ||
    normalizeResolverSource(resolverSourceContext.getStore()) ||
    'direct'

  return withInterruptStoreLock(filePath, () => {
    const { store } = readInterruptStore(filePath, v.threadId)
    const idx = store.interrupts.findIndex((r) => r.id === cleanId)
    if (idx < 0) {
      return { ok: false, notFound: true, error: `Interrupt not found: ${cleanId}` }
    }

    const existing = store.interrupts[idx]

    // Idempotent: never overwrite an already-resolved interrupt
    if (existing.status === 'resolved') {
      return {
        ok: true,
        alreadyResolved: true,
        interrupt: { ...existing },
        resumePayload: sanitizeResumePayload(existing.resumePayload),
        path: filePath
      }
    }

    // Reject expired interrupts (marking pending -> expired on disk if needed)
    const isExpired =
      existing.status === 'expired' ||
      (existing.status === 'pending' && Number.isFinite(Number(existing.expiresAt)) && now > Number(existing.expiresAt))
    if (isExpired) {
      const expiredRec = existing.status === 'expired' ? { ...existing } : { ...existing, status: 'expired' }
      if (existing.status !== 'expired') {
        const next = [...store.interrupts]
        next[idx] = expiredRec
        writeInterruptStore(filePath, v.threadId, next, now)
      }
      return {
        ok: false,
        expired: true,
        interrupt: expiredRec,
        error: `Interrupt ${cleanId} has expired`
      }
    }

    const cleanAnswer = redactInterruptText(String(answer ?? '').trim()).slice(0, 4000)
    if (!cleanAnswer) {
      return { ok: false, error: 'Interrupt resolution answer must be non-empty' }
    }

    const cleanBy = String(resolvedBy || 'human').trim().slice(0, 64) || 'human'
    const cleanNote = redactInterruptText(String(note ?? '').trim()).slice(0, 1000)

    const resolvedRec = {
      ...existing,
      status: 'resolved',
      resolvedAt: now,
      resolution: cleanAnswer,
      resolvedBy: cleanBy,
      resolvedBySource: cleanSource,
      note: cleanNote
    }

    const next = [...store.interrupts]
    next[idx] = resolvedRec
    writeInterruptStore(filePath, v.threadId, next, now)

    return {
      ok: true,
      alreadyResolved: false,
      interrupt: resolvedRec,
      resumePayload: sanitizeResumePayload(resolvedRec.resumePayload),
      path: filePath
    }
  })
}

/**
 * List thread interrupts, auto-marking expired pending records when `nowMs > expiresAt`.
 */
export function listThreadInterrupts({
  threadId,
  threadsBaseDir,
  status = null,
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error, interrupts: [], pendingCount: 0 }
  }

  const now = normalizeNowMs(nowMs)
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const { store } = readInterruptStore(filePath, v.threadId)
  const initialPass = applyExpirationPass(store.interrupts, now)
  let updated = initialPass.interrupts

  if (initialPass.changed) {
    updated = withInterruptStoreLock(filePath, () => {
      const { store: freshStore } = readInterruptStore(filePath, v.threadId)
      const freshPass = applyExpirationPass(freshStore.interrupts, now)
      if (freshPass.changed) {
        writeInterruptStore(filePath, v.threadId, freshPass.interrupts, now)
      }
      return freshPass.interrupts
    })
  }

  const pendingCount = updated.filter((r) => r.status === 'pending').length
  const statusFilter = status ? String(status).trim().toLowerCase() : null
  const filtered = statusFilter ? updated.filter((r) => r.status === statusFilter) : updated
  const sorted = [...filtered].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))

  return {
    ok: true,
    threadId: v.threadId,
    interrupts: sorted,
    pendingCount,
    totalCount: updated.length,
    path: filePath
  }
}

/**
 * Retrieve a single interrupt record by `interruptId` (updating expiry status if needed).
 */
export function getInterruptRecord({
  threadId,
  threadsBaseDir,
  interruptId,
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, interrupt: null, error: v.error }
  }
  const cleanId = String(interruptId ?? '').trim()
  if (!INTERRUPT_ID_RE.test(cleanId)) {
    return { ok: false, interrupt: null, error: 'Invalid interruptId format (expected int_<10hex>)' }
  }

  const now = normalizeNowMs(nowMs)
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const { store } = readInterruptStore(filePath, v.threadId)
  const idx = store.interrupts.findIndex((r) => r.id === cleanId)
  if (idx < 0) {
    return { ok: false, notFound: true, interrupt: null, error: `Interrupt not found: ${cleanId}` }
  }

  let rec = store.interrupts[idx]
  if (rec.status === 'pending' && Number.isFinite(Number(rec.expiresAt)) && now > Number(rec.expiresAt)) {
    rec = withInterruptStoreLock(filePath, () => {
      const { store: freshStore } = readInterruptStore(filePath, v.threadId)
      const freshIdx = freshStore.interrupts.findIndex((r) => r.id === cleanId)
      if (freshIdx < 0) return null
      let freshRec = freshStore.interrupts[freshIdx]
      if (
        freshRec.status === 'pending' &&
        Number.isFinite(Number(freshRec.expiresAt)) &&
        now > Number(freshRec.expiresAt)
      ) {
        freshRec = { ...freshRec, status: 'expired' }
        const next = [...freshStore.interrupts]
        next[freshIdx] = freshRec
        writeInterruptStore(filePath, v.threadId, next, now)
      }
      return freshRec
    })
    if (!rec) {
      return { ok: false, notFound: true, interrupt: null, error: `Interrupt not found: ${cleanId}` }
    }
  }

  return {
    ok: true,
    interrupt: { ...rec },
    path: filePath
  }
}

registerInterruptRecordCreator(createInterruptRecord)
