/**
 * session-blackboard.mjs — Cross-Worktree Shared Session Blackboard (Conductor v11.0).
 *
 * Design invariants:
 * - Stored in `<baseDir>/<threadId>/blackboard.json` (default `~/.conductor/threads/<threadId>/blackboard.json`)
 *   with `0600` permissions and atomic write-tmp-rename so concurrent worktree workers never read torn JSON.
 * - Strictly separated from the permanent `memfw` vault so unverified working drafts, path claims,
 *   and ephemeral findings never pollute long-term memory.
 * - Commit-aware staleness: `repo_fact` and `finding` entries recorded at an older `commitSha`
 *   are marked `stale` when `currentHead` advances.
 * - Graded brief compilation (L2 / L1 / L0) with fixed canonical section ordering for prompt-cache stability.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const BLACKBOARD_ENTRY_KINDS = Object.freeze([
  'plan_node',
  'repo_fact',
  'env_fact',
  'claim_lock',
  'finding'
])

export const BLACKBOARD_ENTRY_STATUSES = Object.freeze(['active', 'stale', 'resolved'])
export const BLACKBOARD_ENTRY_SCOPES = Object.freeze(['repo', 'thread_global'])

export const MAX_BLACKBOARD_ENTRIES = 120
export const BLACKBOARD_BRIEF_FILENAME = '.sa-blackboard-brief.md'

const KIND_SET = new Set(BLACKBOARD_ENTRY_KINDS)
const STATUS_SET = new Set(BLACKBOARD_ENTRY_STATUSES)
const SCOPE_SET = new Set(BLACKBOARD_ENTRY_SCOPES)
const COMMIT_SENSITIVE_KINDS = new Set(['repo_fact', 'finding'])

const BB_LOCK_STALE_MS = 15_000
const BB_LOCK_TIMEOUT_MS = 8_000
const BB_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4))

function resolveDefaultBaseDir() {
  return path.join(os.homedir(), '.conductor', 'threads')
}

function sanitizeThreadId(threadId) {
  const raw = String(threadId || '').trim()
  if (!raw) return 'default'
  const cleaned = raw
    .replace(/[/\\]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 96)
  if (cleaned.length >= 1) return cleaned
  return `thread_${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 10)}`
}

function normalizePathValue(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
}

function normalizePaths(rawPaths) {
  const list = Array.isArray(rawPaths)
    ? rawPaths
    : typeof rawPaths === 'string'
      ? rawPaths.split(',')
      : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const p = normalizePathValue(item)
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
    if (out.length >= 32) break
  }
  return out
}

function resolveScopeIdentity(scope = null, worktreePath = null) {
  const cleanScope = String(scope || '').trim().toLowerCase()
  if (cleanScope === 'thread_global') return 'global'
  const normWt = normalizeWorktreePath(worktreePath)
  if (normWt) return `repo:${normWt}`
  return 'unscoped'
}

function makeDedupeKey(kind, key, scope = null, worktreePath = null) {
  const k = String(kind || '').trim().toLowerCase()
  const keyPart = String(key || '').trim().toLowerCase()
  const scopeTag = resolveScopeIdentity(scope, worktreePath)
  return `${k}::${keyPart}::${scopeTag}`
}

function makeEntryId(kind, key, scope = null, worktreePath = null) {
  const hash = crypto
    .createHash('sha1')
    .update(makeDedupeKey(kind, key, scope, worktreePath))
    .digest('hex')
    .slice(0, 10)
  return `bb_${hash}`
}

function bbWaitSync(ms) {
  const delay = Math.max(1, Math.min(200, Math.floor(Number(ms) || 1)))
  try {
    Atomics.wait(BB_SLEEP_VIEW, 0, 0, delay)
  } catch {
    const until = Date.now() + delay
    while (Date.now() < until) {
      // bounded fallback
    }
  }
}

function isOwnerPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return err?.code === 'ESRCH'
  }
}

function inspectBlackboardLock(lockPath, staleMs) {
  let st
  try {
    st = fs.statSync(lockPath)
  } catch (err) {
    return { stale: false, vanished: err?.code === 'ENOENT' }
  }

  let text
  try {
    text = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    return { stale: false, vanished: err?.code === 'ENOENT' }
  }

  const raw = text.trim()
  const ageMs = Date.now() - st.mtimeMs
  const snapshot = { ino: st.ino, pid: null, token: null, raw, corrupt: false }

  if (!raw) {
    return ageMs > staleMs
      ? { stale: true, vanished: false, reason: 'corrupt_old', snapshot: { ...snapshot, corrupt: true } }
      : { stale: false, vanished: false }
  }

  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return ageMs > staleMs
      ? { stale: true, vanished: false, reason: 'corrupt_old', snapshot: { ...snapshot, corrupt: true } }
      : { stale: false, vanished: false }
  }

  const pid = Number(parsed?.pid)
  const token = typeof parsed?.token === 'string' && parsed.token.length > 0 ? parsed.token : null
  snapshot.token = token

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isInteger(pid) && pid > 0) {
    snapshot.pid = pid
    // Never reclaim a live owner PID based on lock age alone
    return isOwnerPidDead(pid)
      ? { stale: true, vanished: false, reason: 'dead_pid', snapshot }
      : { stale: false, vanished: false }
  }

  return ageMs > staleMs
    ? { stale: true, vanished: false, reason: 'corrupt_old', snapshot: { ...snapshot, corrupt: true } }
    : { stale: false, vanished: false }
}

/**
 * Atomically publish a fully initialized `0600` exclusive lockfile via private staging file + POSIX `link(2)`.
 * Writes the full UTF-8 payload buffer to completion before closing and hardlinking into `targetPath`,
 * so no contender can ever observe a 0-byte or partially-written lock/guard file.
 * Fails closed if POSIX `linkSync` is unsupported (never falls back to non-atomic `open('wx') + write`).
 */
function createExclusiveLockFile(targetPath, token) {
  const tmpPath = `${targetPath}.init.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  const payloadBuf = Buffer.from(`${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })}\n`, 'utf8')
  let ino = null
  let fd = null
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600)
    let written = 0
    while (written < payloadBuf.length) {
      const n = fs.writeSync(fd, payloadBuf, written, payloadBuf.length - written)
      if (n <= 0) {
        const err = new Error(`Short write while staging blackboard lock: ${tmpPath}`)
        err.code = 'EIO'
        throw err
      }
      written += n
    }
    try {
      fs.fchmodSync(fd, 0o600)
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    ino = fs.fstatSync(fd).ino
    fs.closeSync(fd)
    fd = null

    fs.linkSync(tmpPath, targetPath)
    return ino
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // ignore staging cleanup error
    }
  }
}

function unlinkOwnedLockFile(targetPath, expectedToken, expectedIno) {
  try {
    const st = fs.statSync(targetPath)
    if (expectedIno !== null && st.ino !== expectedIno) return
    const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8').trim())
    if (parsed?.token === expectedToken) {
      fs.unlinkSync(targetPath)
    }
  } catch {
    // already unlinked or replaced
  }
}

const BB_RECLAIM_MAX_EPOCHS = 16

function buildStaleLockId(snapshot) {
  const inoPart = Number.isFinite(snapshot?.ino) ? String(snapshot.ino) : '0'
  const hashPart = crypto
    .createHash('sha256')
    .update(`${inoPart}:${snapshot?.token || ''}:${snapshot?.raw || ''}`)
    .digest('hex')
    .slice(0, 12)
  return `${inoPart}_${hashPart}`
}

function cleanupVerifiedDeadGuard(deadGuard, staleMs) {
  try {
    const state = inspectBlackboardLock(deadGuard.path, staleMs)
    if (!state.stale || !state.snapshot) return
    if (
      state.snapshot.ino === deadGuard.snapshot.ino &&
      state.snapshot.raw === deadGuard.snapshot.raw
    ) {
      fs.unlinkSync(deadGuard.path)
    }
  } catch {
    // already unlinked or replaced concurrently
  }
}

/**
 * Reclaim a confirmed stale (`dead_pid` or `corrupt_old`) main lock using an epoch-numbered
 * `O_EXCL` guard (`<lockPath>.reclaim.<staleId>.<epoch>`).
 *
 * Never unlinks a competing or abandoned prior guard before winning exclusive `O_EXCL` ownership
 * on a strictly higher epoch: two contenders racing on an abandoned guard both advance to `epoch + 1`
 * and POSIX `O_CREAT|O_EXCL` guarantees at most one winner can inspect & unlink `lockPath`.
 * Prior dead epochs are cleaned up only AFTER `lockPath` has been unlinked or replaced.
 */
function reclaimDeadBlackboardLock(lockPath, snapshot, staleMs) {
  const staleId = buildStaleLockId(snapshot)
  const guardToken = `bbreclaim:${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
  const deadPriorGuards = []
  let guardPath = null
  let guardIno = null

  for (let epoch = 0; epoch < BB_RECLAIM_MAX_EPOCHS && guardIno === null; epoch += 1) {
    const candidatePath = `${lockPath}.reclaim.${staleId}.${epoch}`
    try {
      guardIno = createExclusiveLockFile(candidatePath, guardToken)
      guardPath = candidatePath
    } catch (err) {
      if (err?.code !== 'EEXIST') return { reclaimed: false, vanished: false }
      const guardState = inspectBlackboardLock(candidatePath, staleMs)
      if (guardState.vanished) {
        // Another contender just completed reclamation; let caller re-acquire main lock cleanly
        return { reclaimed: false, vanished: false }
      }
      if (!guardState.stale) {
        // A live owner holds this reclaim epoch right now; back off without interfering
        return { reclaimed: false, vanished: false }
      }
      // Confirmed dead/corrupt prior guard: NEVER unlink before winning a higher O_EXCL epoch
      deadPriorGuards.push({ path: candidatePath, snapshot: guardState.snapshot })
    }
  }

  if (guardIno === null || !guardPath) return { reclaimed: false, vanished: false }

  let targetCleared = false
  try {
    let curSt
    let curRaw
    try {
      curSt = fs.statSync(lockPath)
      curRaw = fs.readFileSync(lockPath, 'utf8').trim()
    } catch (err) {
      targetCleared = err?.code === 'ENOENT'
      return { reclaimed: false, vanished: targetCleared }
    }

    if (Number.isFinite(snapshot.ino) && curSt.ino !== snapshot.ino) {
      targetCleared = true
      return { reclaimed: false, vanished: false }
    }

    if (snapshot.corrupt) {
      if (curRaw !== snapshot.raw || Date.now() - curSt.mtimeMs <= staleMs) {
        targetCleared = true
        return { reclaimed: false, vanished: false }
      }
    } else {
      let curParsed
      try {
        curParsed = JSON.parse(curRaw)
      } catch {
        targetCleared = true
        return { reclaimed: false, vanished: false }
      }
      const curToken = typeof curParsed?.token === 'string' && curParsed.token.length > 0 ? curParsed.token : null
      const curPid = Number(curParsed?.pid)
      if (snapshot.token !== null) {
        if (curToken !== snapshot.token) {
          targetCleared = true
          return { reclaimed: false, vanished: false }
        }
      } else if (curToken !== null || curRaw !== snapshot.raw) {
        targetCleared = true
        return { reclaimed: false, vanished: false }
      }
      if (!Number.isInteger(curPid) || curPid !== snapshot.pid || !isOwnerPidDead(curPid)) {
        targetCleared = true
        return { reclaimed: false, vanished: false }
      }
    }

    try {
      fs.unlinkSync(lockPath)
      targetCleared = true
      return { reclaimed: true, vanished: false }
    } catch (err) {
      targetCleared = err?.code === 'ENOENT'
      return { reclaimed: false, vanished: targetCleared }
    }
  } finally {
    if (targetCleared && deadPriorGuards.length > 0) {
      for (const dead of deadPriorGuards) {
        cleanupVerifiedDeadGuard(dead, staleMs)
      }
    }
    unlinkOwnedLockFile(guardPath, guardToken, guardIno)
  }
}

/**
 * Serialize cross-process blackboard read-modify-write transactions via an atomic `wx` 0600 lockfile.
 * Never reclaims a live owner PID based on age alone; recovers dead-PID (`ESRCH`) or old corrupt locks
 * through an exclusive `.reclaim` guard verifying inode + token before unlinking.
 */
export function withBlackboardLock(filePath, fn, { staleMs = BB_LOCK_STALE_MS, timeoutMs = BB_LOCK_TIMEOUT_MS } = {}) {
  const resolved = path.resolve(String(filePath))
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 })
  const lockPath = `${resolved}.lock`
  const token = `bb:${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
  const effectiveStaleMs = Number.isFinite(Number(staleMs)) && Number(staleMs) > 0 ? Number(staleMs) : BB_LOCK_STALE_MS
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || BB_LOCK_TIMEOUT_MS)

  let acquiredIno = null
  let attempts = 0
  while (acquiredIno === null) {
    try {
      acquiredIno = createExclusiveLockFile(lockPath, token)
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      const state = inspectBlackboardLock(lockPath, effectiveStaleMs)
      if (state.vanished && Date.now() < deadline) {
        continue
      }
      if (state.stale) {
        const res = reclaimDeadBlackboardLock(lockPath, state.snapshot, effectiveStaleMs)
        if ((res.reclaimed || res.vanished) && Date.now() < deadline) {
          continue
        }
      }
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`Timed out acquiring blackboard lock: ${lockPath}`)
        timeoutErr.code = 'BLACKBOARD_LOCK_TIMEOUT'
        throw timeoutErr
      }
      attempts += 1
      bbWaitSync(Math.min(25, 4 + attempts * 2) + crypto.randomInt(0, 5))
    }
  }

  try {
    return fn()
  } finally {
    unlinkOwnedLockFile(lockPath, token, acquiredIno)
  }
}

function atomicWritePrivateFile(filePath, content) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(tmpPath, 0o600)
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function normalizeWorktreePath(rawPath) {
  if (rawPath === null || rawPath === undefined) return null
  const trimmed = String(rawPath).trim()
  if (!trimmed) return null
  const resolved = path.resolve(trimmed).replace(/\\/g, '/')
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved
}

function normalizeScope(rawScope, worktreePath, existingScope = null) {
  if (rawScope !== undefined) {
    if (rawScope === null || rawScope === '') {
      return worktreePath ? 'repo' : null
    }
    const clean = String(rawScope).trim().toLowerCase()
    if (SCOPE_SET.has(clean)) return clean
    return worktreePath ? 'repo' : null
  }
  if (existingScope !== undefined && existingScope !== null && existingScope !== '') {
    const clean = String(existingScope).trim().toLowerCase()
    if (SCOPE_SET.has(clean)) return clean
  }
  return worktreePath ? 'repo' : null
}

function normalizeEntry(raw, existing = null) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Blackboard entry must be an object')
  }
  const rawKind = String(raw.kind ?? existing?.kind ?? 'finding').trim().toLowerCase()
  const kind = KIND_SET.has(rawKind) ? rawKind : 'finding'

  const key = String(raw.key ?? existing?.key ?? '').trim().slice(0, 160)
  if (!key) {
    throw new Error('Blackboard entry requires a non-empty key')
  }

  const summary = String(raw.summary ?? existing?.summary ?? key).replace(/\s+/g, ' ').trim().slice(0, 320)
  const detail = String(raw.detail ?? existing?.detail ?? '').trim().slice(0, 4000)
  const author = String(raw.author ?? existing?.author ?? 'supervisor').trim().slice(0, 80)
  const commitSha = String(raw.commitSha ?? existing?.commitSha ?? '').trim().slice(0, 64)
  const paths = raw.paths !== undefined ? normalizePaths(raw.paths) : normalizePaths(existing?.paths || [])
  const worktreePath =
    raw.worktreePath !== undefined ? normalizeWorktreePath(raw.worktreePath) : normalizeWorktreePath(existing?.worktreePath)
  const scope = normalizeScope(raw.scope, worktreePath, existing?.scope)

  const rawStatus = String(raw.status ?? existing?.status ?? 'active').trim().toLowerCase()
  const status = STATUS_SET.has(rawStatus) ? rawStatus : 'active'

  const updatedAt = raw.updatedAt ? String(raw.updatedAt) : new Date().toISOString()
  const id = String(raw.id || existing?.id || makeEntryId(kind, key, scope, worktreePath)).trim().slice(0, 64)

  return {
    id,
    kind,
    key,
    summary,
    detail,
    author,
    commitSha,
    paths,
    worktreePath,
    scope,
    status,
    updatedAt
  }
}

function readRawBoard(threadId, baseDir) {
  const safeId = sanitizeThreadId(threadId)
  const filePath = getBlackboardPath(threadId, baseDir)
  const empty = {
    version: 1,
    threadId: safeId,
    updatedAt: null,
    entries: []
  }
  try {
    if (!fs.existsSync(filePath)) return { board: empty, filePath }
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      return { board: empty, filePath }
    }
    const entries = []
    for (const item of parsed.entries) {
      if (!item || typeof item !== 'object' || !item.key) continue
      try {
        entries.push(normalizeEntry(item))
      } catch {
        // skip malformed entry
      }
    }
    return {
      board: {
        version: 1,
        threadId: safeId,
        updatedAt: parsed.updatedAt || null,
        entries
      },
      filePath
    }
  } catch {
    return { board: empty, filePath }
  }
}

function shouldMarkEntryStale(entry, currentHead) {
  const head = String(currentHead || '').trim()
  if (!head) return false
  if (!entry || entry.status === 'resolved') return false
  if (!COMMIT_SENSITIVE_KINDS.has(entry.kind)) return false
  const sha = String(entry.commitSha || '').trim()
  return Boolean(sha && sha !== head)
}

function sortTimestampDesc(a, b) {
  const ta = Date.parse(a?.updatedAt || '') || 0
  const tb = Date.parse(b?.updatedAt || '') || 0
  return tb - ta
}

function evictExcessEntries(entries, protectedDedupeKey = '') {
  if (entries.length <= MAX_BLACKBOARD_ENTRIES) return entries

  // Eviction priority: resolved -> stale -> active non-critical -> active env_fact/claim_lock
  // Within each bucket, oldest updatedAt is evicted first.
  const bucketRank = (entry) => {
    if (
      protectedDedupeKey &&
      makeDedupeKey(entry.kind, entry.key, entry.scope, entry.worktreePath) === protectedDedupeKey
    ) {
      return 99
    }
    if (entry.status === 'resolved') return 0
    if (entry.status === 'stale') return 1
    if (entry.kind === 'env_fact' || entry.kind === 'claim_lock') return 3
    return 2
  }

  const indexed = entries.map((entry, idx) => ({
    entry,
    idx,
    rank: bucketRank(entry),
    ts: Date.parse(entry.updatedAt || '') || 0
  }))

  indexed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    if (a.ts !== b.ts) return a.ts - b.ts
    return a.idx - b.idx
  })

  const dropCount = entries.length - MAX_BLACKBOARD_ENTRIES
  const dropSet = new Set(indexed.slice(0, dropCount).map((x) => x.idx))
  return entries.filter((_, idx) => !dropSet.has(idx))
}

function pathsMatchTarget(entryPaths, targetPaths) {
  if (!Array.isArray(entryPaths) || entryPaths.length === 0) return false
  if (!Array.isArray(targetPaths) || targetPaths.length === 0) return false
  const normTargets = targetPaths.map(normalizePathValue).filter(Boolean)
  if (normTargets.length === 0) return false

  for (const rawEp of entryPaths) {
    const ep = normalizePathValue(rawEp)
    if (!ep) continue
    for (const tp of normTargets) {
      if (ep === tp) return true
      if (ep.startsWith(`${tp}/`) || tp.startsWith(`${ep}/`)) return true
      if (path.posix.basename(ep) === path.posix.basename(tp) && path.posix.basename(ep).includes('.')) {
        return true
      }
    }
  }
  return false
}

/**
 * Resolve the absolute path to `<baseDir>/<threadId>/blackboard.json`.
 */
export function getBlackboardPath(threadId, baseDir) {
  const root = baseDir ? path.resolve(String(baseDir)) : resolveDefaultBaseDir()
  const safeId = sanitizeThreadId(threadId)
  return path.join(root, safeId, 'blackboard.json')
}

/**
 * Read the shared session blackboard (read-only view).
 * If `currentHead` is supplied, `repo_fact` and `finding` entries with a different `commitSha`
 * are marked `status: 'stale'` in the returned view without mutating the file on disk.
 */
export function readSessionBlackboard(threadId, { baseDir, currentHead = '' } = {}) {
  const { board, filePath } = readRawBoard(threadId, baseDir)
  const head = String(currentHead || '').trim()
  const entries = board.entries.map((entry) => {
    if (shouldMarkEntryStale(entry, head)) {
      return { ...entry, status: 'stale' }
    }
    return { ...entry }
  })
  return {
    version: board.version,
    threadId: board.threadId,
    updatedAt: board.updatedAt,
    path: filePath,
    entries
  }
}

/**
 * Upsert a blackboard entry atomically (`0600`, cross-process lock + write-tmp-rename).
 * Deduplicates by scope-aware `kind + key + scopeTag` and caps the store at 120 entries.
 */
export function upsertBlackboardEntry(threadId, entry, { baseDir } = {}) {
  const filePath = getBlackboardPath(threadId, baseDir)
  return withBlackboardLock(filePath, () => {
    const { board } = readRawBoard(threadId, baseDir)
    const rawKind = String(entry?.kind || 'finding').trim().toLowerCase()
    const kind = KIND_SET.has(rawKind) ? rawKind : 'finding'
    const rawKey = String(entry?.key || '').trim().slice(0, 160)
    const entryWorktreePath = normalizeWorktreePath(entry?.worktreePath)
    const entryScope = normalizeScope(entry?.scope, entryWorktreePath, null)
    const dedupeKey = makeDedupeKey(kind, rawKey, entryScope, entryWorktreePath)

    const existingIdx = board.entries.findIndex(
      (e) => makeDedupeKey(e.kind, e.key, e.scope, e.worktreePath) === dedupeKey
    )
    const existing = existingIdx >= 0 ? board.entries[existingIdx] : null
    const normalized = normalizeEntry(entry, existing)

    const nextEntries = [...board.entries]
    if (existingIdx >= 0) {
      nextEntries[existingIdx] = normalized
    } else {
      nextEntries.push(normalized)
    }

    const capped = evictExcessEntries(
      nextEntries,
      makeDedupeKey(normalized.kind, normalized.key, normalized.scope, normalized.worktreePath)
    )
    const nowIso = new Date().toISOString()
    const nextBoard = {
      version: 1,
      threadId: board.threadId,
      updatedAt: nowIso,
      entries: capped
    }

    atomicWritePrivateFile(filePath, `${JSON.stringify(nextBoard, null, 2)}\n`)

    return {
      ok: true,
      entry: normalized,
      totalCount: capped.length,
      path: filePath
    }
  })
}

/**
 * Release a `claim_lock` entry scoped to `(key, scope, worktreePath)` without touching
 * claims with the same key in other repositories or scopes.
 */
export function releaseClaimLock(
  threadId,
  key,
  { baseDir, worktreePath = null, scope = null, author = '', summary = '', detail = '', paths } = {}
) {
  const cleanKey = String(key || '').trim().slice(0, 160)
  if (!cleanKey) {
    throw new Error('Blackboard claim release requires a non-empty key')
  }
  const filePath = getBlackboardPath(threadId, baseDir)
  return withBlackboardLock(filePath, () => {
    const { board } = readRawBoard(threadId, baseDir)
    const normWt = normalizeWorktreePath(worktreePath)
    const normScope = normalizeScope(scope, normWt, null)
    const dedupeKey = makeDedupeKey('claim_lock', cleanKey, normScope, normWt)

    const existingIdx = board.entries.findIndex(
      (e) => makeDedupeKey(e.kind, e.key, e.scope, e.worktreePath) === dedupeKey
    )
    if (existingIdx < 0) {
      return {
        ok: true,
        released: false,
        entry: null,
        totalCount: board.entries.length,
        path: filePath
      }
    }

    const existing = board.entries[existingIdx]
    const nowIso = new Date().toISOString()
    const nextEntry = normalizeEntry(
      {
        ...existing,
        status: 'resolved',
        summary: summary ? String(summary).trim() : existing.summary || `Released write lock on ${cleanKey}`,
        ...(detail ? { detail: String(detail).trim() } : {}),
        ...(author ? { author: String(author).trim() } : {}),
        ...(paths !== undefined ? { paths } : {}),
        updatedAt: nowIso
      },
      existing
    )
    const nextEntries = [...board.entries]
    nextEntries[existingIdx] = nextEntry
    const nextBoard = {
      version: 1,
      threadId: board.threadId,
      updatedAt: nowIso,
      entries: nextEntries
    }

    atomicWritePrivateFile(filePath, `${JSON.stringify(nextBoard, null, 2)}\n`)

    return {
      ok: true,
      released: true,
      entry: nextEntry,
      totalCount: nextEntries.length,
      path: filePath
    }
  })
}

/**
 * Persist staleness on disk for active `repo_fact` and `finding` entries whose `commitSha`
 * differs from `currentHead`.
 */
export function markStaleBlackboardEntries(threadId, currentHead, { baseDir } = {}) {
  const head = String(currentHead || '').trim()
  const filePath = getBlackboardPath(threadId, baseDir)
  if (!head) {
    const { board } = readRawBoard(threadId, baseDir)
    return {
      ok: true,
      markedCount: 0,
      totalCount: board.entries.length,
      currentHead: head,
      path: filePath
    }
  }

  return withBlackboardLock(filePath, () => {
    const { board } = readRawBoard(threadId, baseDir)
    if (board.entries.length === 0) {
      return {
        ok: true,
        markedCount: 0,
        totalCount: 0,
        currentHead: head,
        path: filePath
      }
    }

    let markedCount = 0
    const nowIso = new Date().toISOString()
    const nextEntries = board.entries.map((entry) => {
      if (entry.status === 'active' && shouldMarkEntryStale(entry, head)) {
        markedCount += 1
        return { ...entry, status: 'stale', updatedAt: nowIso }
      }
      return entry
    })

    if (markedCount > 0) {
      const nextBoard = {
        version: 1,
        threadId: board.threadId,
        updatedAt: nowIso,
        entries: nextEntries
      }
      atomicWritePrivateFile(filePath, `${JSON.stringify(nextBoard, null, 2)}\n`)
    }

    return {
      ok: true,
      markedCount,
      totalCount: nextEntries.length,
      currentHead: head,
      path: filePath
    }
  })
}

function formatL2Item(entry) {
  const metaParts = []
  if (entry.author) metaParts.push(`by ${entry.author}`)
  if (entry.commitSha) metaParts.push(`@${entry.commitSha.slice(0, 8)}`)
  if (entry.paths.length > 0) metaParts.push(`paths: ${entry.paths.join(', ')}`)
  const meta = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : ''
  const lines = [`- **[${entry.kind}] ${entry.key}**${meta}: ${entry.summary}`]
  if (entry.detail && entry.detail !== entry.summary) {
    lines.push(`  ${entry.detail.replace(/\r?\n/g, '\n  ')}`)
  }
  return lines.join('\n')
}

function formatL1Item(entry) {
  const pathHint = entry.paths.length > 0 ? ` [${entry.paths.slice(0, 3).join(', ')}]` : ''
  const authorHint = entry.author ? ` (${entry.author})` : ''
  return `- [${entry.kind}] ${entry.key}${pathHint}${authorHint}: ${entry.summary}`
}

function formatL0Item(entry) {
  return `- [${entry.status}][${entry.kind}] ${entry.key}: ${entry.summary.slice(0, 120)}`
}

function normalizeScopeFsPath(p) {
  const trimmed = String(p || '').trim()
  if (!trimmed) return ''
  const isAbs = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
  const normalized = isAbs ? path.resolve(trimmed).replace(/\\/g, '/') : trimmed.replace(/\\/g, '/')
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

function isAbsoluteScopePath(p) {
  return p.startsWith('/') || /^[a-zA-Z]:\//.test(p)
}

function isPathWithinScopeWorktree(absPath, targetWt) {
  if (!absPath || !targetWt) return false
  if (targetWt === '/') return absPath.startsWith('/')
  return absPath === targetWt || absPath.startsWith(`${targetWt}/`)
}

/**
 * Shared fail-closed repository-scope predicate for all Blackboard projections
 * (both Brain L1 checkpoint projection and Worker L2/L1/L0 brief compilation).
 */
export function entryMatchesBlackboardWorktreeScope(entry, targetWorktreePath) {
  const rawTarget = String(targetWorktreePath || '').trim()
  if (!rawTarget) return true
  if (!entry || typeof entry !== 'object') return false
  const targetWt = normalizeScopeFsPath(path.resolve(rawTarget))
  if (!targetWt) return true

  // 1. Explicitly thread-global entries apply across repositories
  if (String(entry.scope || '').trim().toLowerCase() === 'thread_global') {
    return true
  }

  const paths = Array.isArray(entry.paths) ? entry.paths.map(normalizeScopeFsPath).filter(Boolean) : []
  const absPaths = paths.filter(isAbsoluteScopePath)

  // 2. Explicit worktreePath provenance: exact normalized match AND no absolute path escaping targetWt
  const rawEntryWt = String(entry.worktreePath || '').trim()
  if (rawEntryWt) {
    const entryWt = normalizeScopeFsPath(path.resolve(rawEntryWt))
    if (entryWt !== targetWt) return false
    if (absPaths.some((p) => !isPathWithinScopeWorktree(p, targetWt))) return false
    return true
  }

  // 3. Conservative legacy fallback (missing worktreePath):
  // INCLUDE ONLY if >= 1 absolute path is strictly inside targetWt AND 0 absolute paths escape targetWt.
  // EXCLUDE unattributed entries with empty or relative-only paths (prevents cross-repo disclosure).
  if (absPaths.length === 0) return false
  return absPaths.every((p) => isPathWithinScopeWorktree(p, targetWt))
}

/**
 * Compile a graded-detail (L2 / L1 / L0) markdown brief for worker injection.
 * Uses fixed canonical section ordering for prompt-cache stability.
 */
export function compileBlackboardBrief({
  threadId,
  baseDir,
  role = '',
  targetPaths = [],
  worktreePath = null,
  currentHead = '',
  maxChars = 2800
} = {}) {
  const board = readSessionBlackboard(threadId, { baseDir, currentHead })
  const entries = worktreePath
    ? board.entries.filter((e) => entryMatchesBlackboardWorktreeScope(e, worktreePath))
    : board.entries
  const staleCount = entries.filter((e) => e.status === 'stale').length

  if (entries.length === 0) {
    return {
      text: '',
      entryCount: 0,
      staleCount: 0,
      path: board.path
    }
  }

  const budget = Math.max(240, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 2800)
  const normTargets = normalizePaths(targetPaths)

  // Partition into stable canonical sections (deterministic ordering for prompt-cache prefix stability)
  const envFacts = []
  const claimLocks = []
  const matchedActive = []
  const siblingActive = []
  const staleOrOlder = []

  for (const entry of entries) {
    if (entry.status !== 'active') {
      staleOrOlder.push(entry)
      continue
    }
    if (entry.kind === 'env_fact') {
      envFacts.push(entry)
    } else if (entry.kind === 'claim_lock') {
      claimLocks.push(entry)
    } else if (pathsMatchTarget(entry.paths, normTargets)) {
      matchedActive.push(entry)
    } else {
      siblingActive.push(entry)
    }
  }

  // Sort deterministically: key ascending within L2 sections to stabilize cache prefixes,
  // newest-first within sibling/stale lists with L0 demotion for older siblings.
  const byKeyAsc = (a, b) => a.key.localeCompare(b.key)
  envFacts.sort(byKeyAsc)
  claimLocks.sort(byKeyAsc)
  matchedActive.sort(byKeyAsc)
  siblingActive.sort(sortTimestampDesc)
  staleOrOlder.sort(sortTimestampDesc)

  // Demote older sibling entries beyond top 10 to L0
  const l1Siblings = siblingActive.slice(0, 10)
  const olderSiblings = siblingActive.slice(10)
  const l0Entries = [...staleOrOlder, ...olderSiblings]

  const headerParts = [`thread=${board.threadId}`, `entries=${entries.length}`]
  if (staleCount > 0) headerParts.push(`stale=${staleCount}`)
  if (role) headerParts.push(`role=${String(role).trim()}`)
  const header = `# Session Blackboard (${headerParts.join(' · ')})`

  // Canonical fixed section order
  const sections = [
    { title: '## Environment & Runtime Facts (L2)', items: envFacts.map(formatL2Item) },
    { title: '## Active Claim Locks (L2)', items: claimLocks.map(formatL2Item) },
    { title: '## Target-Matched Context (L2)', items: matchedActive.map(formatL2Item) },
    { title: '## Sibling Findings & Plan Nodes (L1)', items: l1Siblings.map(formatL1Item) },
    { title: '## Stale / Historical Entries (L0)', items: l0Entries.map(formatL0Item) }
  ]

  const outBlocks = [header]
  let currentLen = header.length
  let omittedCount = 0

  for (const sec of sections) {
    if (sec.items.length === 0) continue
    const sectionHeader = `\n\n${sec.title}`
    const addedLines = []

    for (let i = 0; i < sec.items.length; i += 1) {
      const line = sec.items[i]
      const extraCost = (addedLines.length === 0 ? sectionHeader.length : 0) + 1 + line.length
      // Reserve 36 chars for potential truncation notice
      if (currentLen + extraCost + 36 > budget) {
        if (addedLines.length === 0 && currentLen + sectionHeader.length + 80 <= budget) {
          const room = Math.max(40, budget - currentLen - sectionHeader.length - 40)
          const truncated = `${line.slice(0, room)}…`
          addedLines.push(truncated)
          currentLen += sectionHeader.length + 1 + truncated.length
          omittedCount += sec.items.length - i - 1
        } else {
          omittedCount += sec.items.length - i
        }
        break
      }
      if (addedLines.length === 0) currentLen += sectionHeader.length
      addedLines.push(line)
      currentLen += 1 + line.length
    }

    if (addedLines.length > 0) {
      outBlocks.push(`${sec.title}\n${addedLines.join('\n')}`)
    }
  }

  let text = outBlocks.join('\n\n')
  if (omittedCount > 0) {
    const suffix = `\n\n_(+${omittedCount} more entries truncated for budget)_`
    if (text.length + suffix.length <= budget) {
      text += suffix
    } else {
      text = `${text.slice(0, Math.max(0, budget - suffix.length))}${suffix}`
    }
  }
  if (text.length > budget) {
    text = text.slice(0, budget)
  }

  return {
    text,
    entryCount: entries.length,
    staleCount,
    path: board.path
  }
}

/**
 * Atomically write the compiled blackboard brief to `.sa-blackboard-brief.md` (`0600`)
 * inside `scratchDir` (or `<baseDir>/<threadId>/` if `scratchDir` is omitted).
 * Returns the written file path.
 */
export function writeBlackboardBriefFile(threadId, briefText, { scratchDir = '', baseDir } = {}) {
  const targetDir = scratchDir
    ? path.resolve(String(scratchDir))
    : path.dirname(getBlackboardPath(threadId, baseDir))
  const filePath = path.join(targetDir, BLACKBOARD_BRIEF_FILENAME)
  atomicWritePrivateFile(filePath, `${String(briefText || '').trim()}\n`)
  return filePath
}
