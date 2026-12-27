/**
 * Goal-Driven Iterative Autopilot (`worker/orchestrator/goal-autopilot.mjs`) — v13.8.0
 *
 * Wraps Conductor's static single-plan `wavePipeline` inside a persistent, bounded outer
 * Goal Loop so complex multi-phase engineering goals continuously roll forward:
 *
 *   Goal Ledger -> Iteration k (Planner / Waves) -> Completion Gate -> Iteration k+1 -> GOAL_MET
 *
 * instead of stopping prematurely after one wave and forcing the human to type "请继续".
 *
 * Safety & Circuit-Breaker Invariants (Fail-Closed):
 *   1. User Control & Read-Only Guard: NEVER overrides `autoContinueOnWakeup === false`,
 *      `autonomousDelivery !== true`, active read-only user constraints, or pending attention cards.
 *   2. Active Work Respect: NEVER interrupts mid-batch progress replies while jobs or waves are in-flight.
 *   3. Hard Circuit Breakers: strictly enforces `maxIterations`, `maxWallClockMs`,
 *      `maxNoProgressRounds` (via deterministic SHA-256 progress fingerprints), and
 *      human-only blocker passthrough (credentials / 2FA / destructive approval).
 *   4. Zero-LLM Deterministic Gate: zero extra model hops for stop detection; `0600` ledger persistence.
 */

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { classifyDeliveryState } from '../decision/index.mjs'
import {
  evaluateGoalTerminationContract,
  formatMetaBacklogL0Summary,
  loadMetaBacklog,
  saveMetaBacklog
} from './meta-backlog-store.mjs'

export const GOAL_LEDGER_VERSION = 1
export const GOAL_VERIFIED_COMPLETE_TOKEN = 'GOAL_VERIFIED_COMPLETE'

const DEFAULT_MAX_ITERATIONS = 8
const DEFAULT_MAX_NO_PROGRESS_ROUNDS = 2
const DEFAULT_MAX_WALL_CLOCK_MS = 4 * 60 * 60 * 1000
const MAX_TURN_GOAL_CONTINUATIONS = 2

const SIMPLE_READONLY_USER_RE = /(?:只读|禁止改代码|不要修改(?:任何)?(?:代码|文件)|read[\s-]*only|do not modify)/i
const SIMPLE_READONLY_REVOKE_RE = /(?:开始修|开始改|现在改|解除只读|可以改码)/i

function fallbackHasReadOnlyUserConstraint(thread) {
  let active = false
  for (const m of thread?.messages || []) {
    if (m?.role !== 'user') continue
    const t = String(m.content || '').trim()
    if (!t) continue
    if (SIMPLE_READONLY_REVOKE_RE.test(t)) active = false
    else if (SIMPLE_READONLY_USER_RE.test(t)) active = true
  }
  return active
}

const HUMAN_BLOCKER_RE =
  /(?:需要你|需人工|请提供|缺少.{0,12}(?:凭据|密码|token|api[\s_-]?key|密钥|2fa|验证码|授权)|破坏性操作|无法绕过|captcha|permission denied|login required|等待你(?:拍板|确认|输入|决定))/i

const INCOMPLETE_DELIVERY_PHRASE_RE =
  /(?:未\s*push\s*\/?\s*merge|尚未(?:合入|合并|推送|复核|验证|修复|完成)|待(?:复核|审查|合入|合并|推送|处理|继续)|下一步(?:建议|计划|需要|将)|后续(?:计划|迭代|步骤)|回复[「"']?继续[」"']?|remaining\s+(?:tasks?|milestones?|steps?)|not\s+yet\s+(?:merged|pushed|reviewed))/i

const EXPLICIT_COMPLETE_RE =
  /(?:GOAL_VERIFIED_COMPLETE|全部目标已完成|所有里程碑已完成|全部验收通过且已收口)/i

function clampInt(raw, fallback, minVal, maxVal) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(minVal, Math.min(maxVal, Math.floor(n)))
}

function normalizeMilestoneStatus(raw) {
  const s = String(raw || 'pending').trim().toLowerCase()
  if (['pending', 'in_progress', 'done', 'blocked'].includes(s)) return s
  return 'pending'
}

export function persistGoalLedgerSnapshot(ledger, scratchDir) {
  if (!ledger || !scratchDir) return null
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
    const outPath = path.join(scratchDir, 'goal-ledger.json')
    const tmp = `${outPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(tmp, 0o600)
    } catch {
      // ignore chmod errors on restricted filesystems
    }
    fs.renameSync(tmp, outPath)
    return outPath
  } catch {
    return null
  }
}

export function initOrUpdateGoalLedger(
  thread,
  {
    objective = '',
    acceptanceCriteria = [],
    milestones = [],
    maxIterations = DEFAULT_MAX_ITERATIONS,
    maxNoProgressRounds = DEFAULT_MAX_NO_PROGRESS_ROUNDS,
    maxWallClockMs = DEFAULT_MAX_WALL_CLOCK_MS,
    scratchDir = '',
    now = Date.now()
  } = {}
) {
  if (!thread || typeof thread !== 'object') return null
  const existing = thread.goalLedger && typeof thread.goalLedger === 'object' ? thread.goalLedger : null
  const cleanObjective = String(objective || existing?.objective || '').trim().slice(0, 600)
  if (!cleanObjective) return existing

  const normCriteria = Array.isArray(acceptanceCriteria) && acceptanceCriteria.length > 0
    ? acceptanceCriteria.map((c) => String(c || '').trim()).filter(Boolean).slice(0, 12)
    : Array.isArray(existing?.acceptanceCriteria)
      ? existing.acceptanceCriteria
      : []

  const existingById = new Map(
    (Array.isArray(existing?.milestones) ? existing.milestones : []).map((m) => [m.id, m])
  )
  const normMilestones =
    Array.isArray(milestones) && milestones.length > 0
      ? milestones.slice(0, 16).map((m, idx) => {
          const id = String(m?.id || `M${idx + 1}`).trim()
          const prev = existingById.get(id)
          return {
            id,
            title: String(m?.title || prev?.title || `Milestone ${idx + 1}`).trim().slice(0, 160),
            status: normalizeMilestoneStatus(m?.status || prev?.status || 'pending'),
            note: String(m?.note ?? prev?.note ?? '').trim().slice(0, 240),
            updatedAt: now
          }
        })
      : Array.isArray(existing?.milestones)
        ? existing.milestones
        : []

  const ledger = {
    version: GOAL_LEDGER_VERSION,
    goalId: existing?.goalId || `goal_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    status: existing?.status === 'halted' ? 'active' : existing?.status || 'active',
    objective: cleanObjective,
    acceptanceCriteria: normCriteria,
    milestones: normMilestones,
    iteration: Math.max(1, Number(existing?.iteration || 1)),
    maxIterations: clampInt(maxIterations, existing?.maxIterations || DEFAULT_MAX_ITERATIONS, 1, 24),
    noProgressStreak: Math.max(0, Number(existing?.noProgressStreak || 0)),
    maxNoProgressRounds: clampInt(maxNoProgressRounds, existing?.maxNoProgressRounds || DEFAULT_MAX_NO_PROGRESS_ROUNDS, 1, 6),
    startedAt: Number(existing?.startedAt || now),
    updatedAt: now,
    maxWallClockMs: clampInt(maxWallClockMs, existing?.maxWallClockMs || DEFAULT_MAX_WALL_CLOCK_MS, 60_000, 12 * 60 * 60 * 1000),
    lastProgressFingerprint: existing?.lastProgressFingerprint || null,
    lastHaltReason: null,
    history: Array.isArray(existing?.history) ? existing.history.slice(-20) : []
  }

  thread.goalLedger = ledger
  if (scratchDir) persistGoalLedgerSnapshot(ledger, scratchDir)
  return ledger
}

export function updateGoalMilestone(thread, milestoneId, status, note = '', { scratchDir = '', now = Date.now() } = {}) {
  const ledger = thread?.goalLedger
  if (!ledger || !Array.isArray(ledger.milestones)) return null
  const target = ledger.milestones.find((m) => m.id === milestoneId)
  if (!target) return null
  target.status = normalizeMilestoneStatus(status)
  if (note) target.note = String(note).trim().slice(0, 240)
  target.updatedAt = now
  ledger.updatedAt = now
  if (scratchDir) persistGoalLedgerSnapshot(ledger, scratchDir)
  return ledger
}

/**
 * Automatically seed or synchronize `thread.goalLedger` whenever a multi-wave `ExecutionPlan`
 * compiles into `thread.wavePipeline`, giving every planner-driven run a durable goal contract.
 */
export function syncGoalLedgerFromPipeline(thread, planOrPipeline, { scratchDir = '', now = Date.now() } = {}) {
  if (!thread || !planOrPipeline) return null
  const objective = String(planOrPipeline.goal || planOrPipeline.title || '').trim()
  const waves = Array.isArray(planOrPipeline.waves) ? planOrPipeline.waves : []
  if (!objective || waves.length === 0) return thread.goalLedger || null

  const existing = thread.goalLedger
  const existingMilestones = Array.isArray(existing?.milestones) ? existing.milestones : []
  const newMilestones = waves.map((w, idx) => {
    const id = `W${idx + 1}`
    const st = String(w?.status || 'pending').toLowerCase()
    const mapped =
      st === 'done' || st === 'completed'
        ? 'done'
        : st === 'running' || st === 'dispatching'
          ? 'in_progress'
          : st === 'failed'
            ? 'blocked'
            : 'pending'
    return {
      id,
      title: String(w?.label || w?.title || `Wave ${idx + 1}`).trim(),
      status: mapped,
      note: ''
    }
  })

  const criteria = Array.isArray(planOrPipeline.acceptanceCriteria) && planOrPipeline.acceptanceCriteria.length > 0
    ? planOrPipeline.acceptanceCriteria
    : ['全部计划波次与独立跨厂商复核通过', '修改已合入目标分支且关键单测全绿']

  return initOrUpdateGoalLedger(thread, {
    objective: existing?.objective || objective,
    acceptanceCriteria: existing?.acceptanceCriteria?.length ? existing.acceptanceCriteria : criteria,
    milestones: existingMilestones.length > 0 ? existingMilestones : newMilestones,
    scratchDir,
    now
  })
}

function readGitProgressSnapshot(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return { head: '', dirtyCount: 0, branch: '' }
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trimEnd()
    const dirtyCount = status ? status.split(/\r?\n/).filter(Boolean).length : 0
    return { head, branch, dirtyCount }
  } catch {
    return { head: '', dirtyCount: 0, branch: '' }
  }
}

/**
 * Deterministic SHA-256 fingerprint of observable progress in this thread + git repo,
 * used by the no-progress circuit breaker to detect infinite zero-progress spinning.
 */
export function computeGoalProgressFingerprint({ thread, worktreePath = '', gitSnapshot = null, metaBacklog = null } = {}) {
  const git = gitSnapshot || readGitProgressSnapshot(worktreePath)
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  let doneWorkers = 0
  let failedWorkers = 0
  let changedFilesCount = 0
  for (const m of msgs) {
    if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
    for (const d of m.delegations) {
      if (!d || (d.role !== 'worker' && d.role !== 'fleet')) continue
      if (d.status === 'done') doneWorkers += 1
      else if (d.status === 'failed' || d.status === 'error') failedWorkers += 1
      if (Array.isArray(d.changedFiles)) changedFilesCount += d.changedFiles.length
    }
  }
  const doneMilestones = (thread?.goalLedger?.milestones || []).filter((m) => m.status === 'done').length
  const mb = metaBacklog || thread?.metaBacklog || null
  const mbDoneChunks = Array.isArray(mb?.chunks)
    ? mb.chunks.filter((c) => c?.status === 'committed' || c?.status === 'done').length
    : 0
  const mbOraclesPass = Array.isArray(mb?.oracles)
    ? mb.oracles.filter((o) => o?.status === 'pass').length
    : 0
  const payload = JSON.stringify({
    head: git.head,
    branch: git.branch,
    dirtyCount: git.dirtyCount,
    doneWorkers,
    failedWorkers,
    changedFilesCount,
    doneMilestones,
    ...(mb ? { metaEpoch: Number(mb.metaEpoch || 0), mbDoneChunks, mbOraclesPass } : {})
  })
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Deterministically inspect a draft `reply` and recent thread delegations to detect
 * unmerged/unreviewed build artifacts or explicit unfinished next steps when autonomous
 * delivery is active.
 */
export function detectIncompleteDeliveryReply(draftReply = '', thread = null) {
  const text = String(draftReply || '').trim()
  if (!text) return { incomplete: false, reasons: [] }
  if (EXPLICIT_COMPLETE_RE.test(text)) return { incomplete: false, reasons: [] }
  if (HUMAN_BLOCKER_RE.test(text)) return { incomplete: false, reasons: [], humanBlocker: true }

  const reasons = []
  if (INCOMPLETE_DELIVERY_PHRASE_RE.test(text)) {
    reasons.push('draft_reply_mentions_unfinished_next_steps_or_unmerged_work')
  }

  // Check if latest completed worker in this turn/thread produced an unreviewed isolated build branch
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const recentBuildBranches = []
  let hasRecentReviewApprove = false
  for (let i = Math.max(0, msgs.length - 8); i < msgs.length; i += 1) {
    const m = msgs[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
    for (const d of m.delegations) {
      if (!d || d.status !== 'done') continue
      if (d.reviewVerdict === 'APPROVE') hasRecentReviewApprove = true
      if (d.isolatedBranch && d.execMode === 'build' && !d.mergedToMain) {
        recentBuildBranches.push(d.isolatedBranch)
      }
    }
  }
  if (recentBuildBranches.length > 0 && !hasRecentReviewApprove && /未\s*(?:push|merge|合入|合并)/i.test(text)) {
    reasons.push(`unmerged_build_branch:${recentBuildBranches.at(-1)}`)
  }

  return { incomplete: reasons.length > 0, reasons, humanBlocker: false }
}

/**
 * Evaluate whether the Brain is allowed to stop on `reply`, or must be intercepted and
 * rolled forward into the next autonomous planning/execution iteration.
 */
export function evaluateGoalStopGuard({
  thread = null,
  policy = null,
  worktreePath = '',
  activeJobCount = 0,
  draftReply = '',
  gitSnapshot = null,
  isReadOnlyActive = null,
  scratchDir = '',
  remainingQuotaPct = null,
  nowMs = Date.now()
} = {}) {
  // 1. User control, non-autonomous mode, or read-only thread -> always allow stop
  if (!thread || thread.autoContinueOnWakeup === false) {
    return { shouldContinue: false, reason: 'auto_continue_disabled' }
  }
  if (policy?.autonomousDelivery !== true) {
    return { shouldContinue: false, reason: 'autonomous_delivery_disabled' }
  }
  const readOnlyFlag =
    typeof isReadOnlyActive === 'boolean' ? isReadOnlyActive : fallbackHasReadOnlyUserConstraint(thread)
  if (readOnlyFlag) {
    return { shouldContinue: false, reason: 'read_only_constraint_active' }
  }
  const hasPendingAttention = (thread.messages || []).some(
    (m) => m?.role === 'assistant' && m.attention && m.attention.status === 'pending'
  )
  if (hasPendingAttention) {
    return { shouldContinue: false, reason: 'pending_attention_card' }
  }

  // 2. Jobs or wavePipeline still in flight -> Brain is only posting mid-batch status; let it sleep cleanly
  if (Number(activeJobCount) > 0 || thread.wavePipeline?.status === 'running') {
    return { shouldContinue: false, reason: 'jobs_still_in_flight' }
  }

  // 2b. Load active 3FS Meta Backlog (works even when dispatch_planner was never used)
  const effectiveScratchDir = scratchDir || thread._scratchDir || ''
  let metaBacklog = null
  try {
    const onDisk = effectiveScratchDir ? loadMetaBacklog(effectiveScratchDir) : null
    const candidate = onDisk || thread.metaBacklog || null
    if (candidate && candidate.status === 'active') metaBacklog = candidate
  } catch {
    metaBacklog = thread.metaBacklog?.status === 'active' ? thread.metaBacklog : null
  }
  const metaContract = metaBacklog
    ? evaluateGoalTerminationContract({ backlog: metaBacklog, remainingQuotaPct, nowMs })
    : null
  const metaHasRemaining = Boolean(metaContract && !metaContract.shouldStop)

  // 3. Explicit verified completion or critical human-only blocker -> allow stop
  //    (If Meta Backlog still has unfinished chunks or failing/pending acceptance oracles,
  //     refuse premature GOAL_VERIFIED_COMPLETE claims!)
  const text = String(draftReply || '').trim()
  if (HUMAN_BLOCKER_RE.test(text)) {
    return { shouldContinue: false, reason: 'human_blocker_passthrough', ...(metaContract ? { metaContract } : {}) }
  }
  if (EXPLICIT_COMPLETE_RE.test(text) && !metaHasRemaining) {
    if (thread.goalLedger && thread.goalLedger.status === 'active') {
      thread.goalLedger.status = 'completed'
      thread.goalLedger.updatedAt = nowMs
    }
    if (metaBacklog && metaContract?.reason === 'goal_complete') {
      metaBacklog.status = 'completed'
      if (effectiveScratchDir) {
        try { saveMetaBacklog(effectiveScratchDir, metaBacklog, { nowMs, force: true }) } catch { /* fail-open */ }
      }
    }
    return { shouldContinue: false, reason: 'goal_verified_complete', ...(metaContract ? { metaContract } : {}) }
  }

  // 3b. Meta Backlog hard safety ceilings (maxIterations, maxWallClockMs, quotaFloorPct, all_remaining_blocked)
  if (
    metaContract &&
    metaContract.shouldStop &&
    metaContract.reason !== 'goal_complete' &&
    metaContract.reason !== 'goal_completed'
  ) {
    return { shouldContinue: false, reason: metaContract.reason, halted: true, metaContract }
  }

  const ledger = thread.goalLedger && thread.goalLedger.status === 'active' ? thread.goalLedger : null
  const incompleteCheck = detectIncompleteDeliveryReply(text, thread)
  const pendingMilestones = ledger
    ? (ledger.milestones || []).filter((m) => m.status === 'pending' || m.status === 'in_progress')
    : []

  if (!ledger && !incompleteCheck.incomplete && !metaHasRemaining) {
    return { shouldContinue: false, reason: 'no_active_goal_or_remaining_work', ...(metaContract ? { metaContract } : {}) }
  }
  if (ledger && pendingMilestones.length === 0 && !incompleteCheck.incomplete && !metaHasRemaining) {
    ledger.status = 'completed'
    ledger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'all_milestones_done', ...(metaContract ? { metaContract } : {}) }
  }

  // 4. Enforce hard circuit breakers when an active ledger exists (or auto-initialize one)
  const activeLedger =
    ledger ||
    initOrUpdateGoalLedger(thread, {
      objective: metaBacklog?.objective || thread.title || 'Autonomous Goal Delivery',
      milestones:
        Array.isArray(metaBacklog?.chunks) && metaBacklog.chunks.length > 0
          ? metaBacklog.chunks.slice(0, 12).map((c) => ({
              id: c.id,
              title: c.title || c.id,
              status: c.status === 'done' || c.status === 'committed' ? 'done' : c.status === 'blocked' ? 'blocked' : c.status === 'leased' || c.status === 'verify' ? 'in_progress' : 'pending'
            }))
          : [
              {
                id: 'M1',
                title: '完成当前未收口分支的跨厂商复核、合入与剩余计划迭代',
                status: 'in_progress'
              }
            ],
      now: nowMs
    })

  if (activeLedger.iteration >= activeLedger.maxIterations) {
    activeLedger.status = 'halted'
    activeLedger.lastHaltReason = 'max_iterations_reached'
    activeLedger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'max_iterations_reached', halted: true, ...(metaContract ? { metaContract } : {}) }
  }
  if (nowMs - activeLedger.startedAt >= activeLedger.maxWallClockMs) {
    activeLedger.status = 'halted'
    activeLedger.lastHaltReason = 'max_wall_clock_reached'
    activeLedger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'max_wall_clock_reached', halted: true, ...(metaContract ? { metaContract } : {}) }
  }

  const fp = computeGoalProgressFingerprint({ thread, worktreePath, gitSnapshot, metaBacklog })
  const madeProgress = !activeLedger.lastProgressFingerprint || activeLedger.lastProgressFingerprint !== fp
  const nextStreak = madeProgress ? 0 : activeLedger.noProgressStreak + 1
  if (nextStreak >= activeLedger.maxNoProgressRounds) {
    activeLedger.noProgressStreak = nextStreak
    activeLedger.status = 'halted'
    activeLedger.lastHaltReason = 'no_progress_stall'
    activeLedger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'no_progress_stall', halted: true, ...(metaContract ? { metaContract } : {}) }
  }

  const remainingLines = pendingMilestones.map((m) => `- [${m.id}] (${m.status}) ${m.title}`).join('\n')
  const metaL0 = metaBacklog ? formatMetaBacklogL0Summary(metaBacklog) : ''
  const reasonSummary = [
    ...(metaHasRemaining
      ? [
          `Meta Backlog 仍有未收口项 (${metaContract.reason}: remaining=${metaContract.remainingCount}, oracles=${metaContract.oraclesPassed}/${metaContract.oraclesTotal})`
        ]
      : []),
    ...(pendingMilestones.length > 0 ? [`仍有 ${pendingMilestones.length} 个未完成里程碑`] : []),
    ...incompleteCheck.reasons
  ].join('; ')

  return {
    shouldContinue: true,
    reason: reasonSummary || 'active_goal_remaining',
    fingerprint: fp,
    nextStreak,
    nextIteration: activeLedger.iteration + 1,
    ledger: activeLedger,
    ...(metaContract ? { metaContract } : {}),
    continuationPrompt: [
      `[GOAL_AUTOPILOT_CONTINUE · Iteration ${activeLedger.iteration + 1}/${activeLedger.maxIterations}]`,
      `自治目标尚未收口（${reasonSummary}），禁止在此停下来等待用户输入「请继续」！`,
      `目标：${activeLedger.objective}`,
      metaL0 || null,
      remainingLines ? `未完成里程碑：\n${remainingLines}` : null,
      '请立即采取行动：',
      '1. 若有未复核/未合入的隔离分支或剩余阶段，立刻派发独立跨厂商审查/合入 worker（`dispatch_batch` / `dispatch_worker`，默认 `subagents:"auto"`）或通过 `dispatch_planner` 规划下一轮迭代波次；',
      '2. 仅当全部验收标准与 Meta Backlog Oracles 都已被真实测试与独立复核证明通过时，才在最终 `reply` 中包含标记 `GOAL_VERIFIED_COMPLETE` 正式收工；',
      '3. 若遇到真实外部凭据缺失、破坏性操作或必须人类拍板的产品分歧，再说明具体阻塞点停下。'
    ]
      .filter(Boolean)
      .join('\n')
  }
}

const HARD_STOP_GUARD_REASONS = new Set([
  'auto_continue_disabled',
  'autonomous_delivery_disabled',
  'read_only_constraint_active',
  'pending_attention_card',
  'jobs_still_in_flight',
  'max_iterations_reached',
  'max_wall_clock_reached',
  'no_progress_stall',
  'quota_floor_reached',
  'all_remaining_blocked',
  'user_paused',
  'goal_failed'
])

/**
 * Async wrapper around sync `evaluateGoalStopGuard` that consults the active SystemOne
 * Decision Model via `classifyDeliveryState` when configured. Hard circuit breakers and
 * read-only/user-control guards are ALWAYS enforced first and can never be overridden.
 */
export async function evaluateGoalStopGuardWithModel({
  policy = null,
  fetchImpl = globalThis.fetch,
  ...args
} = {}) {
  const base = evaluateGoalStopGuard({ ...args, policy })
  if (HARD_STOP_GUARD_REASONS.has(base.reason)) return base

  const endpoint = String(policy?.decisionEndpoint || '').trim()
  const backend = String(policy?.decisionBackend || '').trim().toLowerCase()
  const draftReply = String(args.draftReply || '').trim()
  if (!endpoint || !/\/systemone/i.test(endpoint) || backend === 'local-bandit' || !draftReply) {
    return base
  }

  const fallbackState =
    base.reason === 'human_blocker_passthrough'
      ? 'needs_human'
      : base.shouldContinue
        ? 'incomplete'
        : 'complete'
  const goalText =
    args.thread?.goalLedger?.objective || args.thread?.metaBacklog?.objective || args.thread?.title || ''
  const cls = await classifyDeliveryState({
    policy,
    assistantReply: draftReply,
    goalText,
    fallbackState,
    fetchImpl
  }).catch(() => null)
  if (!cls || cls.source !== 'systemone') return base

  if (cls.state === 'complete') {
    const { continuationPrompt: _drop, ...stopRest } = base
    return { ...stopRest, shouldContinue: false, reason: 'semantic_complete', semantic: cls }
  }
  if (cls.state === 'needs_human') {
    const { continuationPrompt: _drop, ...stopRest } = base
    return { ...stopRest, shouldContinue: false, reason: 'semantic_human_blocker', semantic: cls }
  }

  // `cls.state === 'incomplete'`: hard circuit breakers & read-only guard already passed.
  if (base.shouldContinue) return { ...base, semantic: cls }

  const thread = args.thread
  if (thread.goalLedger?.status === 'halted') {
    return { shouldContinue: false, reason: thread.goalLedger.lastHaltReason || 'goal_halted', halted: true, semantic: cls }
  }
  const nowMs = Number.isFinite(Number(args.nowMs)) ? Number(args.nowMs) : Date.now()
  const ledger =
    thread.goalLedger ||
    initOrUpdateGoalLedger(thread, {
      objective: goalText || 'Autonomous Goal Delivery',
      milestones: [{ id: 'M1', title: '完成剩余未收口步骤并验证通过', status: 'in_progress' }],
      now: nowMs
    })
  if (ledger.status === 'completed') {
    ledger.status = 'active'
    ledger.updatedAt = nowMs
  }
  if (ledger.iteration >= ledger.maxIterations) {
    ledger.status = 'halted'
    ledger.lastHaltReason = 'max_iterations_reached'
    ledger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'max_iterations_reached', halted: true, semantic: cls }
  }
  if (nowMs - ledger.startedAt >= ledger.maxWallClockMs) {
    ledger.status = 'halted'
    ledger.lastHaltReason = 'max_wall_clock_reached'
    ledger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'max_wall_clock_reached', halted: true, semantic: cls }
  }
  const fp = computeGoalProgressFingerprint({
    thread,
    worktreePath: args.worktreePath || '',
    gitSnapshot: args.gitSnapshot || null
  })
  const madeProgress = !ledger.lastProgressFingerprint || ledger.lastProgressFingerprint !== fp
  const nextStreak = madeProgress ? 0 : ledger.noProgressStreak + 1
  if (nextStreak >= ledger.maxNoProgressRounds) {
    ledger.noProgressStreak = nextStreak
    ledger.status = 'halted'
    ledger.lastHaltReason = 'no_progress_stall'
    ledger.updatedAt = nowMs
    return { shouldContinue: false, reason: 'no_progress_stall', halted: true, semantic: cls }
  }
  return {
    ...base,
    shouldContinue: true,
    reason: 'semantic_incomplete',
    fingerprint: fp,
    nextStreak,
    nextIteration: ledger.iteration + 1,
    ledger,
    semantic: cls,
    continuationPrompt: [
      `[GOAL_AUTOPILOT_CONTINUE · Iteration ${ledger.iteration + 1}/${ledger.maxIterations}]`,
      'SystemOne 判定回复仍存在未收口工作（semantic_incomplete），请继续完成剩余验证与收口步骤，仅在全部验收通过后输出 `GOAL_VERIFIED_COMPLETE`。',
      `目标：${ledger.objective}`
    ].join('\n')
  }
}

/**
 * Minimal-intrusion hook for `turn-executor.mjs` right before finalizing a `reply` action.
 * Returns `true` when the reply was intercepted and the turn loop should `continue` immediately.
 */
export function maybeContinueGoalOnReply({
  finalContent,
  step,
  maxSteps,
  thread,
  assistantMsg,
  worktreeInfo,
  policy,
  turnState,
  loopMessages,
  updateMeter,
  recordThreadEvent,
  persistAndNotify,
  activeJobCount = 0,
  scratchDir = ''
}) {
  if (!turnState || step >= maxSteps) return false
  const prior = Number(turnState.goalContinuations || 0)
  if (prior >= MAX_TURN_GOAL_CONTINUATIONS) return false

  const evalRes = evaluateGoalStopGuard({
    thread,
    policy,
    worktreePath: worktreeInfo?.path || thread?.worktreePath || '',
    activeJobCount,
    draftReply: finalContent,
    scratchDir
  })
  if (!evalRes.shouldContinue) {
    if (evalRes.halted && typeof recordThreadEvent === 'function') {
      recordThreadEvent(thread.id, {
        turnId: assistantMsg?.id || null,
        worktreePath: worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'goal.autopilot_halted',
        payload: {
          goalId: thread.goalLedger?.goalId || null,
          iteration: thread.goalLedger?.iteration || 0,
          reason: evalRes.reason
        }
      })
    }
    return false
  }

  turnState.goalContinuations = prior + 1
  const ledger = evalRes.ledger
  ledger.iteration = evalRes.nextIteration
  ledger.noProgressStreak = evalRes.nextStreak
  ledger.lastProgressFingerprint = evalRes.fingerprint
  ledger.updatedAt = Date.now()
  ledger.history.push({
    iteration: ledger.iteration,
    verdict: 'CONTINUE',
    fingerprint: evalRes.fingerprint,
    ts: ledger.updatedAt,
    summary: String(evalRes.reason || '').slice(0, 180)
  })
  if (ledger.history.length > 20) ledger.history = ledger.history.slice(-20)
  if (scratchDir) persistGoalLedgerSnapshot(ledger, scratchDir)

  if (typeof recordThreadEvent === 'function') {
    recordThreadEvent(thread.id, {
      turnId: assistantMsg?.id || null,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'goal.autopilot_continued',
      payload: {
        goalId: ledger.goalId,
        iteration: ledger.iteration,
        maxIterations: ledger.maxIterations,
        noProgressStreak: ledger.noProgressStreak,
        reason: evalRes.reason
      }
    })
  }

  const nextMeter = typeof updateMeter === 'function' ? updateMeter(Math.min(step + 1, maxSteps)) : ''
  loopMessages.push({ role: 'assistant', content: String(finalContent || '').slice(0, 2000) })
  loopMessages.push({
    role: 'user',
    content: nextMeter ? `${evalRes.continuationPrompt}\n\n${nextMeter}` : evalRes.continuationPrompt
  })
  if (assistantMsg) {
    assistantMsg.intro = `目标自迭代推进中（Iteration ${ledger.iteration}/${ledger.maxIterations}）…`
  }
  if (typeof persistAndNotify === 'function') persistAndNotify()
  return true
}

/**
 * Format an active `thread.goalLedger` summary block to attach to wakeups (including post-restart
 * recovery wakeups and end-of-pipeline wakeups) so the Brain never loses sight of the overarching goal.
 */
export function formatGoalLedgerContextBlock(thread, { scratchDir = '' } = {}) {
  const ledger = thread?.goalLedger
  const effectiveScratchDir = scratchDir || thread?._scratchDir || ''
  let metaBacklog = null
  try {
    const onDisk = effectiveScratchDir ? loadMetaBacklog(effectiveScratchDir) : null
    const cand = onDisk || thread?.metaBacklog || null
    if (cand && cand.status === 'active') metaBacklog = cand
  } catch {
    metaBacklog = thread?.metaBacklog?.status === 'active' ? thread.metaBacklog : null
  }
  const metaL0 = metaBacklog ? formatMetaBacklogL0Summary(metaBacklog) : ''
  if ((!ledger || ledger.status !== 'active') && !metaL0) return ''
  const lines = []
  if (ledger && ledger.status === 'active') {
    const pending = (ledger.milestones || []).filter((m) => m.status === 'pending' || m.status === 'in_progress')
    const doneCount = (ledger.milestones || []).filter((m) => m.status === 'done').length
    const totalCount = (ledger.milestones || []).length
    lines.push(
      `[ACTIVE GOAL AUTOPILOT · Iteration ${ledger.iteration}/${ledger.maxIterations} · ${doneCount}/${totalCount} 里程碑完成]`,
      `总目标：${ledger.objective}`
    )
    if (pending.length > 0) {
      lines.push('待完成里程碑：')
      for (const m of pending.slice(0, 6)) {
        lines.push(`- [${m.id}] (${m.status}) ${m.title}`)
      }
    }
  }
  if (metaL0) lines.push(metaL0)
  lines.push(
    '指令：本波次完成后，若总目标仍有剩余里程碑、Meta Backlog 切片或未通过 Oracles，直接继续派发下一轮迭代，不要停下来等用户输入「请继续」；全部验收通过后在最终回复中写入 `GOAL_VERIFIED_COMPLETE`。'
  )
  return lines.join('\n')
}
