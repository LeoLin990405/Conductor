/**
 * worker/orchestrator/lane-scheduler.mjs — Fast/Long Lane Admission, Role Soft Budgets
 * & Barrier Straggler Detach Policy (v14.2.0)
 *
 * Pure zero-sibling-import leaf module (enforces SPEC-v140 INV-SDD-3 acyclic DAG):
 *   1. Fast/Long Lane Isolation (`classifyTaskLane`, `canAdmitWorkerOnLane`):
 *      Reserves express slot(s) for fast read-only / short slices (`research`, `review`,
 *      `architect`, `plan`) when `maxConcurrentWorkers >= 3` so long-running `implement` /
 *      `debug` workers can never starve the queue.
 *   2. Soft Time Budget Early Warnings (`ROLE_SOFT_BUDGET_SEC`, `evaluateSoftBudgetWarning`):
 *      Surfaces visible `job.straggler_warning` telemetry well before hard watchdog kill.
 *   3. Barrier Straggler Detach (`evaluateBarrierStragglerDetach`):
 *      When fast sibling workers in a `barrier` batch have already settled and remaining
 *      slow sibling(s) exceed either (3x settled median & >= 8m elapsed after 3m grace)
 *      or the 10m hard wait cap since first settlement, detaches the straggler(s) to
 *      independent background execution (`requiresRebaseBeforeMerge: true`) and releases
 *      the completed fast results immediately.
 */

export const FAST_LANE_ROLES = Object.freeze(new Set(['research', 'review', 'architect']))
export const LONG_LANE_ROLES = Object.freeze(new Set(['implement', 'debug', 'worker']))
export const DEFAULT_FAST_LANE_RESERVE = 1

export const ROLE_SOFT_BUDGET_SEC = Object.freeze({
  research: 480,
  review: 480,
  architect: 600,
  implement: 1080,
  debug: 1080,
  worker: 1080,
  fleet: 900,
  shell: 300
})

export const DEFAULT_STRAGGLER_DETACH_POLICY = Object.freeze({
  minWaitAfterFirstSettledMs: 180_000, // 3 min grace after first sibling settles
  medianMultiplier: 3.0, // straggler running >= 3x median duration of settled siblings
  minStragglerElapsedMs: 480_000, // straggler must have run >= 8 min before relative detach
  hardWaitAfterFirstSettledMs: 600_000 // hard ceiling: 10 min after first sibling settled
})

export function sanitizeFastLaneReserve(raw, fallback = DEFAULT_FAST_LANE_RESERVE) {
  if (raw === null || raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(3, Math.floor(n)))
}

/**
 * Classify a worker task into the `fast` (express) or `long` lane.
 * Read-only `research` / `review` / `architect` / `plan` tasks and explicit short timeouts
 * (`<= 900s`) use the `fast` lane; mutating `implement` / `debug` tasks use the `long` lane.
 */
export function classifyTaskLane({ role = '', mode = '', timeoutSec = null } = {}) {
  const cleanRole = String(role || '').trim().toLowerCase()
  const cleanMode = String(mode || '').trim().toLowerCase()
  if (cleanMode === 'plan' || FAST_LANE_ROLES.has(cleanRole)) return 'fast'
  const tSec = Number(timeoutSec)
  if (Number.isFinite(tSec) && tSec > 0 && tSec <= 900 && !LONG_LANE_ROLES.has(cleanRole)) {
    return 'fast'
  }
  return 'long'
}

/**
 * Lane-aware concurrency admission check.
 * - When `maxConcurrentWorkers <= 2` or `fastLaneReserve <= 0`, behaves identically to a flat cap.
 * - When `maxConcurrentWorkers >= 3` and `fastLaneReserve >= 1`, caps concurrent `long`-lane
 *   workers at `max(1, maxConcurrentWorkers - fastLaneReserve)` so at least `fastLaneReserve`
 *   express slot(s) stay available for fast `research` / `review` / `plan` work.
 */
export function canAdmitWorkerOnLane({
  task = {},
  activeTasks = [],
  maxConcurrentWorkers = 4,
  fastLaneReserve = DEFAULT_FAST_LANE_RESERVE
} = {}) {
  const maxWorkers = Math.max(1, Math.floor(Number(maxConcurrentWorkers) || 2))
  const active = Array.isArray(activeTasks) ? activeTasks.filter(Boolean) : []
  const totalActive = active.length
  const lane = classifyTaskLane({
    role: task?.role,
    mode: task?.mode,
    timeoutSec: task?.timeoutSec ?? task?.timeout_s
  })

  if (totalActive >= maxWorkers) {
    return {
      allowed: false,
      lane,
      reason: 'max_concurrent_workers_reached',
      totalActive,
      longActive: active.filter((t) => classifyTaskLane(t) === 'long').length,
      longCap: maxWorkers
    }
  }

  const effectiveReserve =
    maxWorkers >= 3 ? Math.min(maxWorkers - 1, sanitizeFastLaneReserve(fastLaneReserve, DEFAULT_FAST_LANE_RESERVE)) : 0
  const longCap = Math.max(1, maxWorkers - effectiveReserve)
  const longActive = active.filter((t) => classifyTaskLane(t) === 'long').length

  if (lane === 'long' && effectiveReserve > 0 && longActive >= longCap) {
    return {
      allowed: false,
      lane,
      reason: 'fast_lane_slot_reserved',
      totalActive,
      longActive,
      longCap
    }
  }

  return {
    allowed: true,
    lane,
    reason: 'admitted',
    totalActive,
    longActive,
    longCap
  }
}

function inferJobRole(job) {
  const explicit = String(job?.pill?.workerRole || job?.act?.role || job?.meta?.role || '').trim().toLowerCase()
  if (explicit) return explicit
  const cmd = String(job?.act?.command || '')
  const m = cmd.match(/--role\s+([a-zA-Z0-9_-]+)/)
  if (m?.[1]) return m[1].trim().toLowerCase()
  return 'worker'
}

/**
 * Evaluate whether a running background job has crossed its role soft time budget.
 * Pure check — never mutates state; caller is responsible for one-shot warning tracking.
 */
export function evaluateSoftBudgetWarning({
  job,
  nowMs = Date.now(),
  budgets = ROLE_SOFT_BUDGET_SEC
} = {}) {
  if (!job || job.status !== 'running' || job.waitingLock || job.phase === 'queued') {
    return { exceeded: false, elapsedSec: 0, softBudgetSec: 0, role: '', lane: 'long' }
  }
  const role = inferJobRole(job)
  const lane = classifyTaskLane({ role, mode: job?.act?.mode || job?.pill?.mode || '' })
  const softBudgetSec = Number(budgets?.[role] ?? budgets?.worker ?? ROLE_SOFT_BUDGET_SEC.worker)
  if (!Number.isFinite(softBudgetSec) || softBudgetSec <= 0) {
    return { exceeded: false, elapsedSec: 0, softBudgetSec: 0, role, lane }
  }
  const startedAt = Number(job.startedAt || job?.pill?.startedAt || nowMs)
  const elapsedSec = Math.max(0, Math.round((nowMs - startedAt) / 1000))
  return {
    exceeded: elapsedSec >= softBudgetSec,
    elapsedSec,
    softBudgetSec,
    role,
    lane
  }
}

function computeMedian(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Determine whether an active batch barrier has slow straggler(s) blocking already-settled
 * fast sibling workers and should perform a non-destructive partial release (detaching slow
 * sibling(s) into independent background execution with rebase-before-merge protection).
 */
export function evaluateBarrierStragglerDetach({
  barrier,
  activeJobs = null,
  nowMs = Date.now(),
  policy = DEFAULT_STRAGGLER_DETACH_POLICY
} = {}) {
  const noDetach = {
    shouldDetach: false,
    reason: '',
    detachedJobIds: [],
    settledMedianSec: 0,
    waitSinceFirstSettledSec: 0
  }
  if (!barrier || barrier.released) return noDetach

  const settledList = Array.isArray(barrier.settledEntries) ? barrier.settledEntries : []
  const expectedIds = Array.isArray(barrier.jobIds) ? barrier.jobIds : []
  const settledIdSet = new Set(settledList.map((e) => e?.jobId).filter(Boolean))
  const pendingIds = expectedIds.filter((id) => !settledIdSet.has(id))

  if (settledList.length === 0 || pendingIds.length === 0) return noDetach

  const minGraceMs = Math.max(1000, Number(policy?.minWaitAfterFirstSettledMs ?? DEFAULT_STRAGGLER_DETACH_POLICY.minWaitAfterFirstSettledMs))
  const hardWaitMs = Math.max(minGraceMs, Number(policy?.hardWaitAfterFirstSettledMs ?? DEFAULT_STRAGGLER_DETACH_POLICY.hardWaitAfterFirstSettledMs))
  const minStragglerMs = Math.max(1000, Number(policy?.minStragglerElapsedMs ?? DEFAULT_STRAGGLER_DETACH_POLICY.minStragglerElapsedMs))
  const mult = Math.max(1.5, Number(policy?.medianMultiplier ?? DEFAULT_STRAGGLER_DETACH_POLICY.medianMultiplier))

  const firstSettledAt = Math.min(
    ...settledList.map((e) => Number(e.settledAt || nowMs)).filter((ts) => Number.isFinite(ts) && ts > 0)
  )
  const waitSinceFirstMs = Math.max(0, nowMs - firstSettledAt)
  if (waitSinceFirstMs < minGraceMs) return noDetach

  const settledDurationsSec = settledList.map((e) => Math.max(1, Number(e.elapsedSec || 0)))
  const medianSec = Math.max(1, Math.round(computeMedian(settledDurationsSec)))
  const waitSec = Math.round(waitSinceFirstMs / 1000)

  const lookupJob = (jid) => {
    if (!activeJobs) return null
    if (activeJobs instanceof Map) return activeJobs.get(jid) || null
    return activeJobs[jid] || null
  }

  const stragglerIds = []
  let triggerReason = ''

  for (const jid of pendingIds) {
    const job = lookupJob(jid)
    // Skip jobs still queued waiting for a lock (not actively running slowly)
    if (job && (job.waitingLock === true || job.phase === 'queued')) continue
    const startedAt = Number(job?.startedAt || job?.pill?.startedAt || barrier.createdAt || nowMs)
    const elapsedMs = Math.max(0, nowMs - startedAt)
    const elapsedSec = Math.round(elapsedMs / 1000)

    if (waitSinceFirstMs >= hardWaitMs) {
      stragglerIds.push(jid)
      triggerReason = triggerReason || `hard_wait_cap:${waitSec}s`
    } else if (elapsedMs >= minStragglerMs && elapsedSec >= medianSec * mult) {
      stragglerIds.push(jid)
      triggerReason = triggerReason || `straggler_ratio:${elapsedSec}s>=${mult}x(${medianSec}s)`
    }
  }

  if (stragglerIds.length === 0) return noDetach

  // Only release when ALL pending jobs qualify for detach (so remaining settled jobs can release cleanly)
  if (stragglerIds.length < pendingIds.length) {
    return noDetach
  }

  return {
    shouldDetach: true,
    reason: triggerReason,
    detachedJobIds: stragglerIds,
    settledMedianSec: medianSec,
    waitSinceFirstSettledSec: waitSec
  }
}

/**
 * Build mandatory Rebase-Before-Merge guard injected when a previously detached straggler
 * finally completes and wakes Super-Agent.
 */
export function buildDetachedStragglerRebaseGuard(job) {
  if (!job?.requiresRebaseBeforeMerge) return ''
  const originBarrier = String(job.detachedFromBarrierId || 'batch').trim()
  return [
    `[慢尾剥离回合 · 合并前必做 Rebase 门禁]`,
    `本任务此前因耗时较长已从并行批次 (${originBarrier}) 剥离转后台继续执行；在此期间先行放行的快任务可能已合并更新 \`main\`。`,
    `强制要求：若本任务产出了代码修改或分支提交，**严禁直接盲合进 \`main\`**——必须先在隔离 worktree 中对最新 \`main\` 执行 rebase/冲突核查并重跑定向回归测试通过后，方可进入审阅或合并流程。`
  ].join('\n')
}
