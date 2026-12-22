/**
 * worker/orchestrator/wave-pipeline.mjs — First-Class Multi-Wave Pipeline Queue (v12.5.0)
 *
 * Enables Super-Agent to declare and automatically advance multi-wave execution pipelines
 * (`Wave 1 -> Wave 2 -> ... -> Wave N`) without prematurely terminating on Wave 1 settlement:
 *   - Immutable ownership: every wave dispatch attempt gets a unique `(pipelineId, waveIndex,
 *     dispatchAttemptId)` tuple attached to spawned jobs, batch barriers, and confirmation cards.
 *     Stale or unrelated jobs/barriers can never settle, overwrite, or promote the active wave.
 *   - Full spawn & membership accounting: tracks `expectedJobCount`, `spawnedJobIds`,
 *     `completedJobIds`, `failedJobIds`, and `preSpawnFailedCount` so partial pre-spawn failures
 *     and `each`-mode mid-wave completions never prematurely or falsely advance.
 *   - Strict separation between passive queue visibility (`QUEUE_STATUS`) and authorized
 *     next-wave continuation (`NEXT_WAVE_PENDING`, emitted ONLY when a wave is `awaiting_brain`).
 *   - Pure Node.js ESM, zero runtime npm dependencies, persisted cleanly on `thread.wavePipeline`.
 */

import crypto from 'node:crypto'

export const MAX_PIPELINE_WAVES = 6
export const VALID_WAVE_ADVANCE_MODES = new Set(['brain', 'auto'])

function cleanText(raw, maxLen = 200) {
  const s = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

export function createDispatchAttemptId() {
  return `att_${crypto.randomBytes(4).toString('hex')}`
}

export function makeWaveOwnership(pipelineId, waveIndex, dispatchAttemptId) {
  if (!pipelineId || !Number.isInteger(waveIndex) || !dispatchAttemptId) return null
  return Object.freeze({
    pipelineId: String(pipelineId),
    waveIndex,
    dispatchAttemptId: String(dispatchAttemptId)
  })
}

export function ownershipMatchesWave(pipe, wave, ownership) {
  if (!pipe || pipe.status !== 'running' || !wave || !ownership) return false
  return (
    String(pipe.pipelineId || '') === String(ownership.pipelineId || '') &&
    Number(wave.index) === Number(ownership.waveIndex) &&
    Boolean(wave.dispatchAttemptId) &&
    String(wave.dispatchAttemptId) === String(ownership.dispatchAttemptId || '')
  )
}

/**
 * Create a new normalized `thread.wavePipeline` state object and attach it to `thread`.
 * Any previously running pipeline on `thread` is explicitly marked `'superseded'` so its
 * in-flight jobs cannot interfere with the new pipeline.
 */
export function attachWavePipelineToThread(
  thread,
  { title = '', waves = [], turnId = null, now = Date.now() } = {}
) {
  if (!thread || typeof thread !== 'object' || !Array.isArray(waves) || waves.length === 0) {
    return null
  }
  const pipelineId = `pipe_${crypto.randomBytes(5).toString('hex')}`
  const prev = thread.wavePipeline
  if (prev && prev.status === 'running') {
    prev.status = 'superseded'
    prev.supersededBy = pipelineId
    prev.finishedAt = now
    prev.updatedAt = now
    if (Array.isArray(prev.waves)) {
      for (const pw of prev.waves) {
        if (pw && ['running', 'pending', 'awaiting_brain', 'awaiting_approval'].includes(pw.status)) {
          pw.status = 'superseded'
          pw.finishedAt = now
        }
      }
    }
  }

  const wave0AttemptId = createDispatchAttemptId()
  const normalizedWaves = waves.slice(0, MAX_PIPELINE_WAVES).map((w, idx) => {
    const workerList = Array.isArray(w?.workers) ? w.workers.map((wk) => ({ ...wk })) : []
    return {
      index: idx,
      id: `wave_${idx + 1}`,
      label: cleanText(w?.label || `Wave ${idx + 1}`, 80) || `Wave ${idx + 1}`,
      advanceMode: idx === 0 ? 'auto' : w?.advanceMode === 'auto' ? 'auto' : 'brain',
      wakeupPolicy: w?.wakeupPolicy === 'each' ? 'each' : w?.wakeupPolicy === 'barrier' ? 'barrier' : 'barrier',
      goalHint: cleanText(w?.goalHint || '', 400),
      workers: workerList,
      status: idx === 0 ? 'running' : 'pending',
      barrierId: null,
      dispatchAttemptId: idx === 0 ? wave0AttemptId : null,
      expectedJobCount: idx === 0 ? workerList.length : 0,
      spawnedJobIds: [],
      completedJobIds: [],
      failedJobIds: [],
      preSpawnFailedCount: 0,
      hadFailure: false,
      startedAt: idx === 0 ? now : null,
      finishedAt: null,
      summary: ''
    }
  })

  const pipeline = {
    pipelineId,
    title: cleanText(title || normalizedWaves[0]?.label || '多波次流水线', 120),
    originTurnId: turnId || null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    status: 'running',
    currentWaveIndex: 0,
    waves: normalizedWaves
  }
  thread.wavePipeline = pipeline
  return pipeline
}

/**
 * Return queued waves that still need to execute (`'pending'`, `'awaiting_brain'`, or `'awaiting_approval'`).
 */
export function getPendingWaves(thread) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return []
  return pipe.waves.filter(
    (w) => w && (w.status === 'pending' || w.status === 'awaiting_brain' || w.status === 'awaiting_approval')
  )
}

export function hasPendingWaves(thread) {
  return getPendingWaves(thread).length > 0
}

export function getActiveWave(thread) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return null
  const idx = Number.isInteger(pipe.currentWaveIndex) ? pipe.currentWaveIndex : 0
  return pipe.waves[idx] || null
}

/**
 * Allocate a fresh immutable `(pipelineId, waveIndex, dispatchAttemptId)` for launching a wave.
 */
export function prepareWaveDispatchAttempt(thread, waveIndex, { expectedJobCount = 0, now = Date.now() } = {}) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return null
  const wave = pipe.waves[waveIndex]
  if (!wave) return null
  const attemptId = createDispatchAttemptId()
  wave.dispatchAttemptId = attemptId
  wave.barrierId = null
  wave.expectedJobCount = Math.max(0, Number(expectedJobCount) || 0)
  wave.spawnedJobIds = []
  wave.completedJobIds = []
  wave.failedJobIds = []
  wave.preSpawnFailedCount = 0
  wave.hadFailure = false
  wave.status = 'running'
  wave.startedAt = wave.startedAt || now
  pipe.currentWaveIndex = wave.index
  pipe.updatedAt = now
  return makeWaveOwnership(pipe.pipelineId, wave.index, attemptId)
}

/**
 * Record actual spawned jobs, barrier ID, and pre-spawn failures for a wave dispatch attempt.
 * Enforces exact `(pipelineId, waveIndex, dispatchAttemptId)` ownership so unrelated dispatches
 * can never overwrite active wave state.
 */
export function recordWaveDispatchResult(
  thread,
  ownership,
  { barrierId = null, expectedCount = 0, spawnedJobIds = [], preSpawnFailedCount = 0, now = Date.now() } = {}
) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves) || !ownership) return false
  const wave = pipe.waves[ownership.waveIndex]
  if (!ownershipMatchesWave(pipe, wave, ownership)) return false
  const cleanSpawned = Array.from(
    new Set((Array.isArray(spawnedJobIds) ? spawnedJobIds : []).map((id) => String(id || '').trim()).filter(Boolean))
  )
  const preFail = Math.max(0, Number(preSpawnFailedCount) || 0)
  wave.expectedJobCount = Math.max(cleanSpawned.length + preFail, Number(expectedCount) || wave.expectedJobCount || 0)
  wave.spawnedJobIds = cleanSpawned
  wave.preSpawnFailedCount = preFail
  if (preFail > 0) wave.hadFailure = true
  if (barrierId) wave.barrierId = String(barrierId)
  if (cleanSpawned.length > 0) {
    wave.status = 'running'
    if (!wave.startedAt) wave.startedAt = now
  } else if (preFail > 0) {
    wave.status = 'awaiting_brain'
    wave.degradeReason = 'all_workers_pre_spawn_failed'
  }
  pipe.updatedAt = now
  return true
}

/**
 * Bind a registered batch barrier ID to a wave ONLY if ownership matches (or, when legacy callers
 * omit ownership, only if the active wave is running and has no barrier bound yet).
 */
export function bindBarrierToActiveWave(thread, barrierId, ownership = null) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !barrierId) return false
  if (ownership) {
    const wave = pipe.waves?.[ownership.waveIndex]
    if (!ownershipMatchesWave(pipe, wave, ownership)) return false
    if (wave.barrierId && wave.barrierId !== String(barrierId)) return false
    wave.barrierId = String(barrierId)
    wave.status = 'running'
    if (!wave.startedAt) wave.startedAt = Date.now()
    pipe.updatedAt = Date.now()
    return true
  }
  const active = getActiveWave(thread)
  if (!active || active.status !== 'running' || active.barrierId) return false
  active.barrierId = String(barrierId)
  pipe.updatedAt = Date.now()
  return true
}

/**
 * Transition an awaiting wave into `'running'` safely:
 * - If `ownership` is supplied (e.g. human clicked Confirm on a pending approval card), ONLY
 *   transitions that exact `(pipelineId, waveIndex, dispatchAttemptId)` wave from
 *   `'awaiting_approval'` to `'running'` and returns its immutable ownership.
 * - If `allowAwaitingBrain === true` (Brain explicitly dispatching workers on an awaiting_brain turn),
 *   transitions ONLY an `'awaiting_brain'` wave to `'running'`, allocating a fresh `dispatchAttemptId`
 *   and returning its immutable ownership.
 * - Unrelated dispatches NEVER accidentally promote an `'awaiting_approval'` wave.
 */
export function markAwaitingWaveRunning(
  thread,
  { ownership = null, allowAwaitingBrain = false, expectedJobCount = 0, now = Date.now() } = {}
) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return null

  if (ownership) {
    const wave = pipe.waves[ownership.waveIndex]
    if (!ownershipMatchesWave(pipe, wave, ownership)) return null
    if (wave.status !== 'awaiting_approval' && wave.status !== 'running') return null
    wave.status = 'running'
    wave.startedAt = wave.startedAt || now
    if (expectedJobCount > 0) wave.expectedJobCount = expectedJobCount
    pipe.currentWaveIndex = wave.index
    pipe.updatedAt = now
    return { wave, ownership: makeWaveOwnership(pipe.pipelineId, wave.index, wave.dispatchAttemptId) }
  }

  if (allowAwaitingBrain) {
    const wave = pipe.waves.find((w) => w && w.status === 'awaiting_brain')
    if (!wave) return null
    const nextOwnership = prepareWaveDispatchAttempt(thread, wave.index, { expectedJobCount, now })
    return nextOwnership ? { wave, ownership: nextOwnership } : null
  }

  return null
}

/**
 * Mark a wave that hit human confirmation (`awaiting_dispatch`) as `'awaiting_approval'`.
 */
export function markWaveAwaitingApproval(thread, waveIndex, { ownership = null, now = Date.now() } = {}) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return null
  const wave = pipe.waves[waveIndex]
  if (!wave) return null
  if (ownership && !ownershipMatchesWave(pipe, wave, ownership)) return null
  wave.status = 'awaiting_approval'
  pipe.currentWaveIndex = wave.index
  pipe.updatedAt = now
  return wave
}

/**
 * Rewind a wave to `'awaiting_brain'` if auto-dispatch degraded to Brain wakeup
 * (e.g., read-only user constraint or pre-spawn failure with zero spawned jobs).
 */
export function degradeWaveToBrainWakeup(thread, waveIndex, { ownership = null, reason = '', now = Date.now() } = {}) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return null
  const wave = pipe.waves[waveIndex]
  if (!wave) return null
  if (ownership && !ownershipMatchesWave(pipe, wave, ownership)) return null
  wave.status = 'awaiting_brain'
  wave.barrierId = null
  wave.spawnedJobIds = []
  wave.completedJobIds = []
  wave.failedJobIds = []
  if (reason) wave.degradeReason = cleanText(reason, 180)
  pipe.currentWaveIndex = wave.index
  pipe.updatedAt = now
  return wave
}

export function recordRunningWaveFailure(thread, { ownership = null, jobId = null, now = Date.now() } = {}) {
  const pipe = thread?.wavePipeline
  const active = getActiveWave(thread)
  if (!pipe || !active || active.status !== 'running') return false
  if (ownership && !ownershipMatchesWave(pipe, active, ownership)) return false
  active.hadFailure = true
  if (jobId && Array.isArray(active.failedJobIds) && !active.failedJobIds.includes(String(jobId))) {
    active.failedJobIds.push(String(jobId))
  }
  pipe.updatedAt = now
  return true
}

/**
 * Settle the active wave when its owned job/barrier finishes and determine the exact next step:
 *   - Enforces immutable `(pipelineId, waveIndex, dispatchAttemptId)` ownership when provided
 *     (and rejects unowned completions whenever `requireOwnership !== false`).
 *   - For `barrier` waves: requires exact `barrierId === cur.barrierId`.
 *   - For `each` waves: tracks every `spawnedJobIds` member; returns `'wave_still_running'` until
 *     ALL spawned jobs of THAT wave attempt have terminated (preventing premature Wave N+1 launch).
 *   - Any `preSpawnFailedCount > 0`, failed member, or `hadFailure` forces `effectiveAllDone = false`,
 *     preventing incomplete waves from auto-advancing.
 */
export function advanceWavePipelineOnSettlement(
  thread,
  {
    ownership = null,
    requireOwnership = true,
    jobId = '',
    status = 'done',
    barrierId = '',
    allDone = true,
    settledSummary = '',
    now = Date.now()
  } = {}
) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves) || pipe.waves.length === 0) {
    return { handled: false, action: 'none', pipeline: pipe || null }
  }

  const curIdx = Number.isInteger(pipe.currentWaveIndex) ? pipe.currentWaveIndex : 0
  const cur = pipe.waves[curIdx]
  if (!cur || cur.status !== 'running') {
    return { handled: false, action: 'no_running_wave', pipeline: pipe }
  }

  if (requireOwnership || ownership) {
    if (!ownership || !ownershipMatchesWave(pipe, cur, ownership)) {
      return { handled: false, action: 'unowned_or_stale_job', pipeline: pipe }
    }
  }

  if (cur.barrierId) {
    if (!barrierId || cur.barrierId !== barrierId) {
      return { handled: false, action: 'unrelated_barrier', pipeline: pipe }
    }
  } else if (barrierId) {
    // Active wave does NOT use a barrier, yet an unrelated barrier arrived
    return { handled: false, action: 'unrelated_barrier', pipeline: pipe }
  }

  const normStatus = String(status || 'done').toLowerCase()
  const isCancelled = normStatus === 'cancelled'

  // For `each`-mode waves (no barrierId) with tracked `spawnedJobIds`, accumulate exact member
  // completions and refuse to settle until every spawned member of this attempt has settled.
  if (!cur.barrierId && Array.isArray(cur.spawnedJobIds) && cur.spawnedJobIds.length > 0 && jobId) {
    const jid = String(jobId)
    if (!cur.spawnedJobIds.includes(jid)) {
      return { handled: false, action: 'unowned_or_stale_job', pipeline: pipe }
    }
    if (!Array.isArray(cur.completedJobIds)) cur.completedJobIds = []
    if (!Array.isArray(cur.failedJobIds)) cur.failedJobIds = []
    if (normStatus === 'done') {
      if (!cur.completedJobIds.includes(jid)) cur.completedJobIds.push(jid)
    } else {
      cur.hadFailure = true
      if (!cur.failedJobIds.includes(jid)) cur.failedJobIds.push(jid)
    }
    const settledSet = new Set([...cur.completedJobIds, ...cur.failedJobIds])
    const remainingJobIds = cur.spawnedJobIds.filter((id) => !settledSet.has(id))
    pipe.updatedAt = now
    if (remainingJobIds.length > 0) {
      return {
        handled: true,
        action: 'wave_still_running',
        settledWave: null,
        nextWave: null,
        remainingJobIds,
        remainingWaves: getPendingWaves(thread),
        pipeline: pipe
      }
    }
  }

  const preSpawnFailed = Number(cur.preSpawnFailedCount || 0) > 0
  const memberFailed = Array.isArray(cur.failedJobIds) && cur.failedJobIds.length > 0
  const effectiveAllDone = Boolean(allDone && !cur.hadFailure && !preSpawnFailed && !memberFailed && !isCancelled)
  cur.status = isCancelled
    ? 'cancelled'
    : effectiveAllDone
      ? 'done'
      : normStatus === 'failed' || normStatus === 'error'
        ? 'failed'
        : 'partial'
  cur.finishedAt = now
  if (settledSummary) cur.summary = cleanText(settledSummary, 400)
  pipe.updatedAt = now

  const nextWave = pipe.waves.find((w) => w && w.index > curIdx && w.status === 'pending') || null

  if (isCancelled) {
    for (const w of pipe.waves) {
      if (w && (w.status === 'pending' || w.status === 'awaiting_brain' || w.status === 'awaiting_approval')) {
        w.status = 'cancelled'
        w.finishedAt = now
      }
    }
    pipe.status = 'cancelled'
    pipe.finishedAt = now
    return {
      handled: true,
      action: 'pipeline_cancelled',
      settledWave: cur,
      nextWave: null,
      remainingWaves: [],
      pipeline: pipe
    }
  }

  if (!nextWave) {
    pipe.status = effectiveAllDone ? 'completed' : 'failed'
    pipe.finishedAt = now
    return {
      handled: true,
      action: 'pipeline_completed',
      settledWave: cur,
      nextWave: null,
      remainingWaves: [],
      pipeline: pipe
    }
  }

  pipe.currentWaveIndex = nextWave.index
  if (
    nextWave.advanceMode === 'auto' &&
    effectiveAllDone &&
    Array.isArray(nextWave.workers) &&
    nextWave.workers.length > 0
  ) {
    const nextOwnership = prepareWaveDispatchAttempt(thread, nextWave.index, {
      expectedJobCount: nextWave.workers.length,
      now
    })
    return {
      handled: true,
      action: 'auto_dispatch_next_wave',
      settledWave: cur,
      nextWave,
      nextOwnership,
      remainingWaves: getPendingWaves(thread),
      pipeline: pipe
    }
  }

  nextWave.status = 'awaiting_brain'
  if (preSpawnFailed && !nextWave.degradeReason) {
    nextWave.degradeReason = 'previous_wave_partial_pre_spawn_failure'
  }
  return {
    handled: true,
    action: 'wake_brain_for_next_wave',
    settledWave: cur,
    nextWave,
    remainingWaves: getPendingWaves(thread),
    pipeline: pipe
  }
}

/**
 * Cancel an active pipeline cleanly (called on `/stop`, `cancelAllJobs`, `rejectDispatch`, or thread reset)
 * so queued waves never fire as ghost dispatches after user cancellation.
 */
export function cancelWavePipeline(thread, reason = 'cancelled', { ownership = null, now = Date.now() } = {}) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running') return false
  if (ownership && String(pipe.pipelineId || '') !== String(ownership.pipelineId || '')) {
    return false
  }
  pipe.status = 'cancelled'
  pipe.cancelReason = cleanText(reason, 120)
  pipe.finishedAt = now
  pipe.updatedAt = now
  if (Array.isArray(pipe.waves)) {
    for (const w of pipe.waves) {
      if (w && (w.status === 'running' || w.status === 'pending' || w.status === 'awaiting_brain' || w.status === 'awaiting_approval')) {
        w.status = 'cancelled'
        w.finishedAt = now
      }
    }
  }
  return true
}

/**
 * Compile a static auto-wave's worker specs into `bashActions` using the shared
 * `compileStructuredDispatchToBash` compiler so auto-advance shares 100% of the normal dispatch path.
 */
export function compileAutoWaveBashActions(wave, { scratchDir = '', compileFn, now = Date.now() } = {}) {
  if (!wave || !Array.isArray(wave.workers) || wave.workers.length === 0) {
    return { ok: false, error: 'empty_auto_wave', bashActions: [], waveWakeupPolicy: 'each' }
  }
  const totalWorkers = wave.workers.length
  const waveBatchGroupId = `wave_${wave.index}_${now.toString(36)}`
  const waveWakeupPolicy = wave.wakeupPolicy === 'each' ? 'each' : totalWorkers >= 2 ? 'barrier' : 'each'
  const bashActions = []
  for (let i = 0; i < totalWorkers; i += 1) {
    const workerAct = {
      ...wave.workers[i],
      action: 'dispatch_worker',
      ...(totalWorkers > 1 ? { _batchSize: totalWorkers, _batchIndex: i } : {})
    }
    const compiled = compileFn(workerAct, {
      scratchDir,
      ...(totalWorkers > 1 ? { parallelCount: totalWorkers } : {})
    })
    if (!compiled?.ok || !compiled.command) {
      return { ok: false, error: compiled?.error || `invalid_auto_wave_worker_${i}`, bashActions: [], waveWakeupPolicy }
    }
    bashActions.push({
      action: 'bash',
      command: compiled.command,
      timeoutSec: compiled.timeoutSec ?? workerAct.timeoutSec ?? 'auto',
      label: compiled.label || workerAct.label || `${wave.label}#${i + 1}`,
      wakeupPolicy: waveWakeupPolicy,
      batchGroupId: waveBatchGroupId,
      _structuredSpec: compiled.structuredSpec || workerAct
    })
  }
  return { ok: true, bashActions, waveWakeupPolicy, totalWorkers }
}

/**
 * Create the auto-wave dispatcher bound to the turn executor's shared `stepDispatcher`
 * so automatic Wave N+1 advancement reuses 100% of routing, safety guards, worktree
 * isolation, confirmation cards, and barrier registration (with zero circular imports).
 */
export function createAutoWaveDispatcher({
  threadsBaseDir,
  superAgent,
  isThreadAsyncEnabled,
  ensureThreadWorkspace,
  compileStructuredDispatchToBash,
  ensureThreadPrefixLedger,
  createTurnPrefixTracker,
  createTurnMeterUpdater,
  DEFAULT_FREEHAND_MAX_STEPS,
  hasActiveReadOnlyUserConstraint,
  hasMutatingWorkerSpec,
  stepDispatcher,
  recordThreadEvent,
  persistAndNotify
}) {
  return async function dispatchAutoWave({
    thread,
    wave,
    settledWave = null,
    pipelineOwnership = null,
    assistantMsg,
    worktreeInfo,
    brain,
    hostId,
    signal
  }) {
    if (!thread || !wave || !Array.isArray(wave.workers) || wave.workers.length === 0) {
      return { ok: false, error: 'empty_auto_wave' }
    }
    if (!isThreadAsyncEnabled(thread)) {
      return { ok: false, error: 'async_dispatch_disabled' }
    }
    if (hasMutatingWorkerSpec(wave.workers) && hasActiveReadOnlyUserConstraint(thread)) {
      return { ok: false, error: 'read_only_user_constraint_requires_brain_confirmation', readOnlyBlocked: true }
    }
    const effectiveOwnership =
      pipelineOwnership ||
      (thread.wavePipeline?.status === 'running'
        ? prepareWaveDispatchAttempt(thread, wave.index, { expectedJobCount: wave.workers.length })
        : null)
    const ws = ensureThreadWorkspace(thread.id, threadsBaseDir)
    const saSnap = superAgent?.getSnapshot?.() || { roster: [], worktrees: [], policy: {} }
    const roster = Array.isArray(saSnap.roster) ? saSnap.roster : []
    const startedAt = Date.now()
    const compiledWave = compileAutoWaveBashActions(wave, {
      scratchDir: ws.scratchDir,
      compileFn: compileStructuredDispatchToBash,
      now: startedAt
    })
    if (!compiledWave.ok) return { ok: false, error: compiledWave.error }
    const { bashActions, waveWakeupPolicy, totalWorkers } = compiledWave

    const loopMessages = []
    ensureThreadPrefixLedger(thread)
    const prefixTracker = createTurnPrefixTracker({ thread, resumeState: null, getLoopMessages: () => loopMessages })
    const turnState = {
      bashCalls: 0,
      workerCalls: 0,
      fleetCalls: 0,
      formatRetries: 0,
      lastRepeatFailSig: '',
      repeatFailCount: 0,
      trippedLoopGuard: false,
      pendingConfirm: false,
      asyncDispatched: false
    }
    const { updateMeter } = createTurnMeterUpdater({
      thread,
      threadsBaseDir,
      assistantMsg,
      startedAt,
      maxSteps: DEFAULT_FREEHAND_MAX_STEPS,
      roster,
      systemPrompt: '',
      getLoopMessages: () => loopMessages,
      getRecalledMemoriesCount: () => 0,
      turnState,
      buildTurnPrefixTelemetry: prefixTracker.buildTurnPrefixTelemetry
    })

    const batchRes = await stepDispatcher.dispatchBashBatch({
      thread,
      userText: `[AUTO_WAVE_ADVANCE] ${wave.label}`,
      assistantMsg,
      worktreeInfo,
      brainId: brain?.id || thread.brainId || 'deepseek-flash',
      targetHost: hostId,
      signal,
      startedAt,
      ws,
      saSnap,
      roster,
      systemPrompt: '',
      recalledMemoryBlock: '',
      recalledMemoriesCount: 0,
      recalledMemFile: null,
      domainHarnessEffective: null,
      loopMessages,
      step: 1,
      maxSteps: DEFAULT_FREEHAND_MAX_STEPS,
      skipConfirmThisStep: false,
      bashActions,
      pipelineOwnership: effectiveOwnership,
      isAutoWave: true,
      turnState,
      prefixTracker,
      updateMeter
    })

    if (assistantMsg.status === 'awaiting_dispatch' || batchRes?.outcome === 'awaiting_dispatch') {
      markWaveAwaitingApproval(thread, wave.index, { ownership: effectiveOwnership })
      persistAndNotify()
      return { ok: true, awaitingApproval: true, ownership: effectiveOwnership }
    }
    const spawnedJobIds = Array.isArray(batchRes?.spawnedJobIds) ? batchRes.spawnedJobIds : []
    if (batchRes?.outcome !== 'async_dispatched' || spawnedJobIds.length === 0) {
      return {
        ok: false,
        error:
          batchRes?.outcome === 'dispatch_failed'
            ? 'auto_wave_pre_spawn_failed'
            : batchRes?.outcome || 'no_jobs_spawned',
        spawnedJobIds,
        expectedCount: batchRes?.expectedCount ?? totalWorkers,
        preSpawnFailedCount: batchRes?.preSpawnFailedCount || 0,
        ownership: effectiveOwnership
      }
    }

    const prevTitle = settledWave ? `Wave ${settledWave.index + 1}（${settledWave.label}）` : '上一波次'
    const partialNote = batchRes.partialFailure
      ? `（注意：${batchRes.preSpawnFailedCount}/${totalWorkers} 个任务启动前失败，待剩余 ${spawnedJobIds.length} 个结束后将唤醒主管处理）`
      : ''
    assistantMsg.status = 'done'
    assistantMsg.intro = ''
    assistantMsg.content = `${prevTitle}已全员完成，已自动派发下一波 **Wave ${wave.index + 1}：${wave.label}**（${spawnedJobIds.length}/${totalWorkers} 个后台任务，${waveWakeupPolicy === 'barrier' ? '全员完成后聚合唤醒' : '逐项唤醒'}）${partialNote}。`
    assistantMsg.brainLabel = brain?.label || assistantMsg.brainLabel || 'Super-Agent'
    assistantMsg.finishedAt = Date.now()
    thread.updatedAt = Date.now()
    updateMeter(1)
    recordThreadEvent(thread.id, {
      turnId: assistantMsg.id,
      worktreePath: worktreeInfo.path,
      worktreeName: worktreeInfo.displayName,
      type: 'turn.completed',
      payload: {
        status: 'done',
        mode: 'auto_wave_dispatch',
        waveIndex: wave.index,
        waveLabel: wave.label,
        workerCount: totalWorkers,
        spawnedCount: spawnedJobIds.length,
        preSpawnFailedCount: batchRes.preSpawnFailedCount || 0
      }
    })
    persistAndNotify()
    return {
      ok: true,
      dispatched: true,
      spawnedJobIds,
      expectedCount: batchRes.expectedCount ?? totalWorkers,
      preSpawnFailedCount: batchRes.preSpawnFailedCount || 0,
      partialFailure: Boolean(batchRes.partialFailure),
      ownership: effectiveOwnership
    }
  }
}

/**
 * Format a pipeline prompt block for async wakeups.
 *
 * Strictly distinguishes:
 * - `authorized: true` (ONLY valid when `targetWave.status === 'awaiting_brain'`): emits
 *   `[MULTI_WAVE_PIPELINE — NEXT_WAVE_PENDING]` authorizing Brain to immediately dispatch the next wave.
 * - `authorized: false` (e.g. `each` wave still has active siblings, or a wave is `awaiting_approval`):
 *   emits passive `[MULTI_WAVE_PIPELINE — QUEUE_STATUS]` visibility explicitly instructing Brain NOT
 *   to dispatch the next wave yet.
 */
export function formatPendingWavesPromptBlock(
  thread,
  { settledWave = null, nextWave = null, authorized = true } = {}
) {
  const pipe = thread?.wavePipeline
  if (!pipe || pipe.status !== 'running' || !Array.isArray(pipe.waves)) return ''
  const pending = getPendingWaves(thread)
  const activeWave = getActiveWave(thread)
  const completedCount = pipe.waves.filter((w) => w.status === 'done' || w.status === 'partial').length
  const totalCount = pipe.waves.length

  if (authorized) {
    const targetWave =
      nextWave && nextWave.status === 'awaiting_brain'
        ? nextWave
        : pending.find((w) => w.status === 'awaiting_brain') || null
    if (!targetWave) return ''

    const settledLine = settledWave
      ? `Just settled: Wave ${settledWave.index + 1} (${settledWave.label}) [status=${settledWave.status}${Number(settledWave.preSpawnFailedCount || 0) > 0 ? `, preSpawnFailed=${settledWave.preSpawnFailedCount}` : ''}]`
      : null
    const remainingAfterTarget = pending
      .filter((w) => w.index !== targetWave.index)
      .map((w) => `Wave ${w.index + 1} (${w.label}, mode=${w.advanceMode})`)

    const workerPreview =
      Array.isArray(targetWave.workers) && targetWave.workers.length > 0
        ? `Planned workers (${targetWave.workers.length}): ${targetWave.workers
            .map((w, i) => `#${i + 1} ${w.label || w.role || 'worker'} [${w.role || 'implement'}/${w.mode || 'build'}]`)
            .join('; ')}`
        : null

    return [
      `[MULTI_WAVE_PIPELINE — NEXT_WAVE_PENDING] pipelineId=${pipe.pipelineId} title="${pipe.title}" progress=${completedCount}/${totalCount}`,
      settledLine,
      `Next wave to dispatch NOW: Wave ${targetWave.index + 1}/${totalCount} — ${targetWave.label} (advanceMode=${targetWave.advanceMode})`,
      targetWave.goalHint ? `Next-wave brief/goal hint: ${targetWave.goalHint}` : null,
      workerPreview,
      targetWave.degradeReason ? `Auto-advance note: ${targetWave.degradeReason}` : null,
      remainingAfterTarget.length > 0 ? `Further queued waves after this one: ${remainingAfterTarget.join(' -> ')}` : null,
      'Instruction: Do NOT stop or output a final delivery reply yet — subsequent waves are still queued. Review the settled wave output/commit SHAs/review verdict above, then IMMEDIATELY dispatch the next wave via {"action":"dispatch_batch","wakeupPolicy":"barrier",...} or {"action":"dispatch_worker",...}. If a review wave returned REQUEST_CHANGES (P0/P1), dispatch a fix wave first before advancing.'
    ]
      .filter(Boolean)
      .join('\n')
  }

  // Informational-only queue visibility (never authorizes launching the next wave early)
  if (pending.length === 0 && (!activeWave || activeWave.status !== 'running')) return ''
  const activeDesc = activeWave
    ? `Active wave: Wave ${activeWave.index + 1}/${totalCount} (${activeWave.label}) [status=${activeWave.status}]`
    : null
  const queuedList = pending.map((w) => `Wave ${w.index + 1} (${w.label}, status=${w.status}, mode=${w.advanceMode})`)
  return [
    `[MULTI_WAVE_PIPELINE — QUEUE_STATUS] pipelineId=${pipe.pipelineId} title="${pipe.title}" progress=${completedCount}/${totalCount}`,
    activeDesc,
    queuedList.length > 0 ? `Queued waves: ${queuedList.join(' -> ')}` : null,
    'Status note: The active wave or a pending human approval card has NOT settled yet. Do NOT dispatch the next queued wave prematurely — wait for the active wave / approval to complete first.'
  ]
    .filter(Boolean)
    .join('\n')
}
