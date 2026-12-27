/**
 * worker/orchestrator/sq-cq-loop.mjs — USRBIO-Style SQ/CQ Continuous Iteration Loop (3FS Pillar 5)
 *
 * Imports ONLY `node:*`, `./meta-backlog-store.mjs`, and `./lane-scheduler.mjs`.
 * Decouples continuous worker scheduling from Brain LLM round-trips:
 *   - Submission Queue (`planSubmissionBatch`): selects DAG-ready chunks that pass file lease
 *     conflict checks and Fast/Long lane admission (`canAdmitWorkerOnLane`).
 *   - Completion Queue (`harvestCompletionBatch`): harvests settled completions, drives chunk
 *     state machine transitions (`build -> verify`, `review/research/test -> done`, retries on
 *     transient failures), tracks SHA-256 progress fingerprints, and deterministically decides
 *     whether to refill SQ directly, wake Brain for oracle/replan, complete, or trip circuit breaker.
 */

import crypto from 'node:crypto'

import { DEFAULT_FAST_LANE_RESERVE, canAdmitWorkerOnLane } from './lane-scheduler.mjs'
import {
  evaluateGoalTerminationContract,
  expireStaleLeases,
  transitionChunkState
} from './meta-backlog-store.mjs'

const DONE_STATUSES = new Set(['committed', 'done'])
const READ_ONLY_OR_VERIFY_ROLES = new Set(['review', 'research', 'architect', 'test', 'verify'])
const BUILD_ROLES = new Set(['implement', 'debug', 'worker'])
const DEFAULT_MAX_NO_PROGRESS_ROUNDS = 3

function normalizeLeasePath(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
}

function buildLiveLeaseOwnerMap(activeFileLeases, nowMs) {
  const owners = new Map()
  if (!activeFileLeases) return owners

  if (activeFileLeases instanceof Set || Array.isArray(activeFileLeases)) {
    for (const filePath of activeFileLeases) {
      const norm = normalizeLeasePath(filePath)
      if (norm) owners.set(norm, '__external__')
    }
    return owners
  }

  const entries = activeFileLeases instanceof Map
    ? Array.from(activeFileLeases.entries())
    : typeof activeFileLeases === 'object'
      ? Object.entries(activeFileLeases)
      : []

  for (const [rawPath, lease] of entries) {
    const norm = normalizeLeasePath(rawPath)
    if (!norm || !lease) continue
    if (typeof lease === 'object') {
      const expiresAt = Number(lease.expiresAt)
      if (Number.isFinite(expiresAt) && expiresAt <= nowMs) continue
      owners.set(norm, String(lease.chunkId || lease.jobId || '__external__'))
    } else {
      owners.set(norm, String(lease))
    }
  }
  return owners
}

function isMutatingChunk(chunk) {
  const role = String(chunk?.role || '').trim().toLowerCase()
  const mode = String(chunk?.mode || '').trim().toLowerCase()
  if (mode === 'plan' || READ_ONLY_OR_VERIFY_ROLES.has(role)) return false
  return mode === 'build' || BUILD_ROLES.has(role)
}

function computeProgressFingerprint(backlog) {
  const chunks = Array.isArray(backlog?.chunks) ? backlog.chunks : []
  const oracles = Array.isArray(backlog?.oracles) ? backlog.oracles : []
  const payload = JSON.stringify({
    mainHead: String(backlog?.mainHead || ''),
    chunks: chunks.map((c) => [c.id, c.status, c.commitSha || '', Number(c.retries || 0)]),
    oracles: oracles.map((o) => [o.id, o.status])
  })
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16)
}

function findReadyPendingChunks(backlog) {
  const chunks = Array.isArray(backlog?.chunks) ? backlog.chunks : []
  const doneIds = new Set(chunks.filter((c) => DONE_STATUSES.has(c?.status)).map((c) => c.id))
  return chunks.filter((c) => {
    if (!c || c.status !== 'pending') return false
    const deps = Array.isArray(c.dependsOn) ? c.dependsOn : []
    return deps.every((d) => doneIds.has(d))
  })
}

/**
 * Submission Queue (SQ): select the next batch of DAG-ready chunks that pass
 * file lease conflict checks and Fast/Long lane concurrency admission.
 */
export function planSubmissionBatch({
  backlog = null,
  activeTasks = [],
  activeFileLeases = {},
  maxConcurrentWorkers = 4,
  fastLaneReserve = DEFAULT_FAST_LANE_RESERVE,
  nowMs = Date.now()
} = {}) {
  const toDispatch = []
  const deferredByLane = []
  const deferredByLease = []
  const deferredByDeps = []

  if (!backlog || backlog.status !== 'active' || !Array.isArray(backlog.chunks)) {
    return { toDispatch, deferredByLane, deferredByLease, deferredByDeps }
  }

  const doneIds = new Set(backlog.chunks.filter((c) => DONE_STATUSES.has(c?.status)).map((c) => c.id))
  const leaseOwners = buildLiveLeaseOwnerMap(activeFileLeases, nowMs)
  const simulatedActive = Array.isArray(activeTasks) ? activeTasks.filter(Boolean).map((t) => ({ ...t })) : []

  for (const chunk of backlog.chunks) {
    if (!chunk || chunk.status !== 'pending') continue

    // 1. DAG dependency barrier
    const deps = Array.isArray(chunk.dependsOn) ? chunk.dependsOn : []
    const missingDeps = deps.filter((d) => !doneIds.has(d))
    if (missingDeps.length > 0) {
      deferredByDeps.push({ chunkId: chunk.id, id: chunk.id, missingDeps })
      continue
    }

    // 2. Active & intra-batch file lease conflict check
    const targetFiles = Array.isArray(chunk.targetFiles)
      ? chunk.targetFiles.map(normalizeLeasePath).filter(Boolean)
      : []
    const conflictingFiles = targetFiles.filter((fp) => {
      const owner = leaseOwners.get(fp)
      return owner !== undefined && owner !== chunk.id
    })
    if (conflictingFiles.length > 0) {
      deferredByLease.push({ chunkId: chunk.id, id: chunk.id, conflictingFiles })
      continue
    }

    // 3. Fast/Long lane concurrency admission via lane-scheduler.mjs
    const admission = canAdmitWorkerOnLane({
      task: { role: chunk.role, mode: chunk.mode, timeoutSec: chunk.timeoutSec },
      activeTasks: simulatedActive,
      maxConcurrentWorkers,
      fastLaneReserve
    })
    if (!admission.allowed) {
      deferredByLane.push({
        chunkId: chunk.id,
        id: chunk.id,
        lane: admission.lane,
        reason: admission.reason
      })
      continue
    }

    toDispatch.push({ ...chunk, lane: admission.lane })
    simulatedActive.push({ role: chunk.role, mode: chunk.mode, timeoutSec: chunk.timeoutSec })
    if (isMutatingChunk(chunk)) {
      for (const fp of targetFiles) leaseOwners.set(fp, chunk.id)
    }
  }

  return { toDispatch, deferredByLane, deferredByLease, deferredByDeps }
}

function normalizeCompletionStatus(raw) {
  const s = String(raw || 'done').trim().toLowerCase()
  if (s === 'done' || s === 'ok' || s === 'success' || s === 'completed') return 'done'
  if (s === 'cancelled' || s === 'canceled') return 'cancelled'
  if (s === 'stalled' || s === 'timeout') return 'stalled'
  return 'failed'
}

function applyOracleUpdates(backlog, oracleUpdates, nowMs) {
  if (!Array.isArray(oracleUpdates) || !Array.isArray(backlog?.oracles)) return
  for (const upd of oracleUpdates) {
    if (!upd?.id) continue
    const target = backlog.oracles.find((o) => o.id === upd.id)
    if (!target) continue
    const st = String(upd.status || '').trim().toLowerCase()
    if (st === 'pass' || st === 'fail' || st === 'pending') {
      target.status = st
      target.lastCheckedAt = nowMs
    }
  }
}

function applySingleCompletion(backlog, completion, nowMs) {
  const chunks = Array.isArray(backlog.chunks) ? backlog.chunks : []
  const chunk =
    chunks.find((c) => c.id === completion?.chunkId) ||
    (completion?.jobId ? chunks.find((c) => c.lease?.jobId === completion.jobId) : null)
  if (!chunk || chunk.status === 'done') return null

  const normStatus = normalizeCompletionStatus(completion.status)
  const verdict = String(completion.verdict || '').trim().toUpperCase()
  const metaBase = {
    nowMs,
    ...(completion.commitSha !== undefined ? { commitSha: completion.commitSha } : {}),
    ...(completion.outputFile !== undefined ? { outputFile: completion.outputFile } : {})
  }

  // Verification completion for a chunk currently in `verify`
  if (chunk.status === 'verify') {
    if (normStatus === 'done' && verdict !== 'REJECT' && verdict !== 'CHANGES_REQUESTED') {
      const target = completion.targetStatus === 'committed' ? 'committed' : 'done'
      const res = transitionChunkState(backlog, chunk.id, target, metaBase)
      return { chunkId: chunk.id, prevStatus: res.prevStatus, nextStatus: res.nextStatus, blocked: false }
    }
    const errMsg = completion.error || verdict || normStatus
    const failedRes = transitionChunkState(backlog, chunk.id, 'failed', {
      ...metaBase,
      lastError: errMsg,
      incrementRetries: true
    })
    const maxRetries = Number(chunk.maxRetries ?? 2)
    const canRetry = completion.noRetry !== true && chunk.retries < maxRetries
    const follow = transitionChunkState(backlog, chunk.id, canRetry ? 'pending' : 'blocked', {
      nowMs,
      lastError: errMsg
    })
    return {
      chunkId: chunk.id,
      prevStatus: failedRes.prevStatus,
      nextStatus: follow.nextStatus,
      blocked: follow.nextStatus === 'blocked'
    }
  }

  // Standard completion for a `leased` chunk
  if (chunk.status === 'leased') {
    if (normStatus === 'cancelled') {
      const res = transitionChunkState(backlog, chunk.id, 'pending', { nowMs, lastError: 'cancelled' })
      return { chunkId: chunk.id, prevStatus: res.prevStatus, nextStatus: res.nextStatus, blocked: false }
    }
    if (normStatus === 'done') {
      const needsVerify = isMutatingChunk(chunk) && chunk.verifyRequired !== false
      const target = needsVerify ? 'verify' : (completion.targetStatus === 'committed' ? 'committed' : 'done')
      const res = transitionChunkState(backlog, chunk.id, target, metaBase)
      return { chunkId: chunk.id, prevStatus: res.prevStatus, nextStatus: res.nextStatus, blocked: false }
    }
    // Failed or stalled leased chunk -> record failure, retry if budget remains, else block
    const errMsg = completion.error || normStatus
    const failedRes = transitionChunkState(backlog, chunk.id, 'failed', {
      ...metaBase,
      lastError: errMsg,
      incrementRetries: true
    })
    const maxRetries = Number(chunk.maxRetries ?? 2)
    const canRetry = completion.noRetry !== true && chunk.retries < maxRetries
    const follow = transitionChunkState(backlog, chunk.id, canRetry ? 'pending' : 'blocked', {
      nowMs,
      lastError: errMsg
    })
    return {
      chunkId: chunk.id,
      prevStatus: failedRes.prevStatus,
      nextStatus: follow.nextStatus,
      blocked: follow.nextStatus === 'blocked'
    }
  }

  return null
}

/**
 * Completion Queue (CQ): harvest settled worker completions, update chunk DAG state,
 * track SHA-256 progress fingerprints, and choose the next loop action without unnecessary Brain turns.
 */
export function harvestCompletionBatch({
  backlog = null,
  completions = [],
  remainingQuotaPct = null,
  maxNoProgressRounds = DEFAULT_MAX_NO_PROGRESS_ROUNDS,
  nowMs = Date.now()
} = {}) {
  if (!backlog || typeof backlog !== 'object') {
    return {
      action: 'halt_circuit_breaker',
      reason: 'no_backlog',
      nextReadyChunks: [],
      summary: 'CQ halt: no active Meta Backlog.'
    }
  }

  const transitions = []
  const newlyBlockedIds = []

  for (const comp of Array.isArray(completions) ? completions : []) {
    applyOracleUpdates(backlog, comp?.oracles, nowMs)
    const applied = applySingleCompletion(backlog, comp, nowMs)
    if (applied) {
      transitions.push(applied)
      if (applied.blocked) newlyBlockedIds.push(applied.chunkId)
    }
  }

  const expired = expireStaleLeases(backlog, nowMs)
  const maxIter = Math.max(1, Number(backlog.maxIterations) || 24)
  if ((Number(backlog.iteration) || 0) < maxIter) {
    backlog.iteration = (Number(backlog.iteration) || 0) + 1
  }
  backlog.updatedAt = nowMs

  const fingerprint = computeProgressFingerprint(backlog)
  const progressed = !backlog.lastProgressFingerprint || backlog.lastProgressFingerprint !== fingerprint
  const untrackedDone =
    transitions.length === 0 &&
    Array.isArray(completions) &&
    completions.some((c) => c && !c.chunkId && c.status === 'done')
  backlog.lastProgressFingerprint = fingerprint
  if (progressed) {
    backlog.noProgressStreak = 0
  } else if (!untrackedDone) {
    backlog.noProgressStreak = (Number(backlog.noProgressStreak) || 0) + 1
  }

  const termination = evaluateGoalTerminationContract({ backlog, remainingQuotaPct, nowMs })
  const nextReadyChunks = findReadyPendingChunks(backlog)
  const verifyChunks = (backlog.chunks || []).filter((c) => c?.status === 'verify')

  const hardCeilings = new Set([
    'max_iterations_reached',
    'max_wall_clock_reached',
    'quota_floor_reached',
    'user_paused',
    'goal_failed'
  ])

  let action = 'sq_refill'
  let reason = 'ready_chunks_available'

  if (termination.shouldStop && hardCeilings.has(termination.reason)) {
    action = 'halt_circuit_breaker'
    reason = termination.reason
  } else if (termination.shouldStop && (termination.reason === 'goal_complete' || termination.reason === 'goal_completed')) {
    backlog.status = 'completed'
    action = 'goal_complete'
    reason = 'all_chunks_and_oracles_passed'
  } else if (backlog.noProgressStreak >= Math.max(1, Number(maxNoProgressRounds) || DEFAULT_MAX_NO_PROGRESS_ROUNDS)) {
    action = 'halt_circuit_breaker'
    reason = 'no_progress_circuit_breaker'
  } else if (newlyBlockedIds.length > 0 || (termination.shouldStop && termination.reason === 'all_remaining_blocked')) {
    action = 'wake_brain_replan'
    reason = newlyBlockedIds.length > 0 ? `chunks_blocked:${newlyBlockedIds.join(',')}` : 'all_remaining_blocked'
  } else if (nextReadyChunks.length > 0) {
    action = 'sq_refill'
    reason = 'ready_chunks_available'
  } else if (termination.inFlightCount > 0) {
    action = 'sq_refill'
    reason = 'awaiting_in_flight_chunks'
  } else if (verifyChunks.length > 0) {
    action = 'wake_brain_oracle_verify'
    reason = 'chunks_awaiting_verification'
  } else if (termination.reason === 'oracles_not_passed') {
    action = 'wake_brain_oracle_verify'
    reason = 'oracles_not_passed'
  } else {
    action = 'wake_brain_replan'
    reason = termination.reason || 'replan_needed'
  }

  const summary = [
    `CQ iter=${backlog.iteration}/${backlog.maxIterations}`,
    `action=${action} (${reason})`,
    `harvested=${transitions.length}`,
    `ready=${nextReadyChunks.length}`,
    `verify=${verifyChunks.length}`,
    `inFlight=${termination.inFlightCount}`,
    `oracles=${termination.oraclesPassed}/${termination.oraclesTotal}`,
    `fp=${fingerprint}`
  ].join(' | ')

  return {
    action,
    reason,
    nextReadyChunks,
    summary,
    fingerprint,
    progressed,
    noProgressStreak: backlog.noProgressStreak,
    transitions,
    expiredLeaseIds: expired.expiredIds,
    termination
  }
}
