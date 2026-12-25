/**
 * tests/v142-straggler-detach-and-lanes.test.mjs
 *
 * Verifies Conductor v14.2.0 Straggler-Proof Scheduling & Fast/Long Lane Isolation:
 *   1. Fast/Long lane admission reserves express slot(s) for `research`/`review`/`architect`/`plan`
 *      when `maxConcurrentWorkers >= 3` while preserving flat-cap backward compatibility at <= 2.
 *   2. Role soft time budgets emit one-shot `job.straggler_warning` without killing live workers.
 *   3. Barrier Straggler Detach releases settled fast siblings non-destructively when slow sibling(s)
 *      cross relative ratio (3x median & >= 8m after 3m grace) or 10m hard wait cap, leaving slow
 *      worker running independently with `requiresRebaseBeforeMerge: true`.
 *   4. Detached straggler's eventual independent wakeup injects the mandatory Rebase-Before-Merge
 *      safety guard so late commits cannot blindly clobber fast commits already merged to `main`.
 *   5. Routing policy persists `fastLaneReserve` and `buildFreehandSystemPrompt` enforces anti-monolith rules.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createAsyncJobPlane } from '../worker/orchestrator/async-job-plane.mjs'
import {
  DEFAULT_FAST_LANE_RESERVE,
  ROLE_SOFT_BUDGET_SEC,
  buildBarrierConsolidatedWakeupPrompt,
  buildDetachedStragglerRebaseGuard,
  buildFreehandSystemPrompt,
  canAdmitWorkerOnLane,
  classifyTaskLane,
  createBatchWakeupBarrierStore,
  evaluateBarrierStragglerDetach,
  evaluateSoftBudgetWarning,
  loadRoutingPolicy,
  saveRoutingPolicy
} from '../worker/orchestrator/index.mjs'

test('v14.2: Fast/Long lane admission prevents long implement tasks from starving fast research/review slices', () => {
  assert.equal(classifyTaskLane({ role: 'review', mode: 'plan' }), 'fast')
  assert.equal(classifyTaskLane({ role: 'research' }), 'fast')
  assert.equal(classifyTaskLane({ role: 'architect' }), 'fast')
  assert.equal(classifyTaskLane({ role: 'implement', mode: 'plan' }), 'fast')
  assert.equal(classifyTaskLane({ role: 'implement', mode: 'build' }), 'long')
  assert.equal(classifyTaskLane({ role: 'debug', mode: 'build' }), 'long')

  // With maxConcurrentWorkers=4, fastLaneReserve=1: 3 long tasks active -> 4th long blocked, fast admitted!
  const threeLongActive = [
    { role: 'implement', mode: 'build' },
    { role: 'debug', mode: 'build' },
    { role: 'implement', mode: 'build' }
  ]
  const fourthLong = canAdmitWorkerOnLane({
    task: { role: 'implement', mode: 'build' },
    activeTasks: threeLongActive,
    maxConcurrentWorkers: 4,
    fastLaneReserve: 1
  })
  assert.equal(fourthLong.allowed, false)
  assert.equal(fourthLong.reason, 'fast_lane_slot_reserved')

  const expressFast = canAdmitWorkerOnLane({
    task: { role: 'review', mode: 'plan' },
    activeTasks: threeLongActive,
    maxConcurrentWorkers: 4,
    fastLaneReserve: 1
  })
  assert.equal(expressFast.allowed, true)
  assert.equal(expressFast.lane, 'fast')

  // Backward compatibility: maxConcurrentWorkers=2 behaves as flat cap (2 long tasks allowed)
  const twoCapSecondLong = canAdmitWorkerOnLane({
    task: { role: 'implement', mode: 'build' },
    activeTasks: [{ role: 'implement', mode: 'build' }],
    maxConcurrentWorkers: 2,
    fastLaneReserve: 1
  })
  assert.equal(twoCapSecondLong.allowed, true)
})

test('v14.2: evaluateSoftBudgetWarning & evaluateBarrierStragglerDetach respect grace, ratio, and hard wait cap', () => {
  const t0 = 1_700_000_000_000
  const runningResearch = {
    id: 'job_r1',
    status: 'running',
    startedAt: t0,
    pill: { workerRole: 'research' }
  }
  assert.equal(evaluateSoftBudgetWarning({ job: runningResearch, nowMs: t0 + 300_000 }).exceeded, false)
  const warn = evaluateSoftBudgetWarning({ job: runningResearch, nowMs: t0 + (ROLE_SOFT_BUDGET_SEC.research + 5) * 1000 })
  assert.equal(warn.exceeded, true)
  assert.equal(warn.role, 'research')
  assert.equal(warn.lane, 'fast')

  // Queued/lock-waiting job must never trigger soft budget warning
  assert.equal(
    evaluateSoftBudgetWarning({ job: { ...runningResearch, waitingLock: true }, nowMs: t0 + 999_000 }).exceeded,
    false
  )

  // Barrier with 2 settled fast jobs (90s, 120s -> median 105s) + 1 slow Claude still running
  const store = createBatchWakeupBarrierStore()
  const reg = store.registerBatchBarrier({
    barrierId: 'bar_strag_1',
    threadId: 'th_1',
    jobIds: ['fast_1', 'fast_2', 'slow_claude'],
    createdAt: t0
  })
  assert.equal(reg.barrierId, 'bar_strag_1')

  store.recordBarrierJobSettlement({ barrierId: 'bar_strag_1', jobId: 'fast_1', status: 'done', title: 'GLM 调研', elapsedSec: 90 })
  store.recordBarrierJobSettlement({ barrierId: 'bar_strag_1', jobId: 'fast_2', status: 'done', title: 'Step5 单测', elapsedSec: 120 })
  const snap = store.getAllActiveBarriers()[0]
  // Normalize settledAt deterministically for test
  snap.settledEntries.forEach((e) => {
    e.settledAt = t0 + 120_000
  })

  const activeJobs = new Map([['slow_claude', { id: 'slow_claude', status: 'running', startedAt: t0 }]])

  // Before 3-min grace after first settled (at t0 + 240s -> only 120s since settled): do NOT detach
  assert.equal(
    evaluateBarrierStragglerDetach({ barrier: snap, activeJobs, nowMs: t0 + 240_000 }).shouldDetach,
    false
  )

  // At t0 + 540s (9 min elapsed >= 8m min & >= 3x105s, and 420s >= 180s grace): DETACH!
  const detachEval = evaluateBarrierStragglerDetach({ barrier: snap, activeJobs, nowMs: t0 + 540_000 })
  assert.equal(detachEval.shouldDetach, true)
  assert.deepEqual(detachEval.detachedJobIds, ['slow_claude'])
  assert.match(detachEval.reason, /^straggler_ratio:/)

  const detachRes = store.detachStragglersFromBarrier({
    barrierId: 'bar_strag_1',
    stragglerJobIds: ['slow_claude'],
    stragglerInfos: [{ jobId: 'slow_claude', title: 'Claude 大重构', agentLabel: 'Claude', elapsedSec: 540 }],
    reason: detachEval.reason,
    nowMs: t0 + 540_000
  })
  assert.equal(detachRes.handled, true)
  assert.equal(detachRes.ready, true)
  assert.equal(detachRes.partialRelease, true)
  assert.equal(detachRes.entries.length, 2)
  assert.equal(detachRes.detachedStragglers.length, 1)

  const prompt = buildBarrierConsolidatedWakeupPrompt({
    entries: detachRes.entries,
    detachedStragglers: detachRes.detachedStragglers,
    threadId: 'th_1',
    barrierId: 'bar_strag_1'
  })
  assert.match(prompt, /批量部分放行·慢尾已转后台/)
  assert.match(prompt, /慢尾后台续跑中/)
  assert.match(prompt, /Claude 大重构/)
})

test('v14.2: asyncJobPlane.scanStragglers detaches slow job, wakes fast siblings early, and injects rebase guard on late completion', async () => {
  const t0 = Date.now() - 60_000
  const events = []
  const wakeupCalls = []
  const activeJobs = new Map()
  const threads = [
    {
      id: 'th_live',
      worktreePath: '/tmp/wt',
      worktreeName: 'wt',
      brainId: 'deepseek-v41',
      autoContinueOnWakeup: true,
      messages: []
    }
  ]

  const plane = createAsyncJobPlane({
    getThreads: () => threads,
    setThreads: () => {},
    isStopped: () => false,
    getSnapshot: () => ({}),
    persistAndNotify: () => {},
    recordThreadEvent: (_tid, ev) => events.push(ev),
    superAgent: { getSnapshot: () => ({ policy: { maxConsecutiveAutoWakeups: 12 }, roster: [] }) },
    resolvePolicyForWorktree: (p) => p,
    resolveWorktreeInfo: () => ({ path: '/tmp/wt', displayName: 'wt' }),
    isThreadAutoContinueEnabled: () => true,
    enqueueThreadBrainTurn: (_tid, fn) => {
      void fn()
    },
    getEventScheduler: () => ({ getJobLastAliveAt: () => t0 }),
    getRunTurnInBackground: () => async (_th, prompt) => {
      wakeupCalls.push({ text: prompt })
    },
    activeAborts: new Map(),
    activeJobs,
    consecutiveWakeupsByThread: new Map(),
    consecutiveFailedWakeupsByThread: new Map(),
    DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 12,
    MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
    SUPERVISOR_BRAINS: [{ id: 'deepseek-v41', label: 'DeepSeek' }],
    fetchImpl: null
  })

  const reg = plane.registerBatchBarrier({
    barrierId: 'bar_e2e',
    threadId: 'th_live',
    turnId: 'turn_1',
    jobIds: ['j_fast', 'j_slow'],
    worktreePath: '/tmp/wt',
    createdAt: t0
  })
  assert.equal(reg.barrierId, 'bar_e2e')

  const slowJob = {
    id: 'j_slow',
    threadId: 'th_live',
    turnId: 'turn_1',
    batchBarrierId: 'bar_e2e',
    status: 'running',
    startedAt: t0,
    worktreeInfo: { path: '/tmp/wt', displayName: 'wt' },
    act: { role: 'implement', mode: 'build', command: 'sa-worker --role implement ...' },
    pill: { key: 'p_slow', title: 'Claude 深度重构', agentId: 'claude', agentLabel: 'Claude', workerRole: 'implement', elapsedMs: 0 }
  }
  activeJobs.set('j_slow', slowJob)

  // Fast job settles at 60s -> barrier waits initially
  const fastJob = {
    id: 'j_fast',
    threadId: 'th_live',
    turnId: 'turn_1',
    batchBarrierId: 'bar_e2e',
    status: 'done',
    startedAt: t0,
    worktreeInfo: { path: '/tmp/wt', displayName: 'wt' },
    pill: { key: 'p_fast', title: 'GLM 文档更新', agentId: 'glm-53', agentLabel: 'GLM', elapsedMs: 60_000, output: 'Done docs' }
  }
  plane.triggerAsyncJobWakeup(fastJob, { ok: true, exitCode: 0, output: 'Done docs' })
  assert.equal(wakeupCalls.length, 0, 'barrier should hold fast job before straggler threshold')

  // Scan at t0 + 20 min (crosses real production defaults: 18m implement soft budget + 10m hard wait cap)
  const scanRes = plane.scanStragglers(t0 + 20 * 60 * 1000)
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(scanRes.warnings, 1)
  assert.equal(scanRes.detachedBarriers, 1)
  assert.ok(events.some((e) => e.type === 'job.straggler_warning' && e.payload.jobId === 'j_slow'))
  assert.ok(events.some((e) => e.type === 'batch.barrier_straggler_detached' && e.payload.barrierId === 'bar_e2e'))
  // Fast job released early!
  assert.equal(wakeupCalls.length, 1)
  assert.match(wakeupCalls[0].text, /批量部分放行·慢尾已转后台/)
  // Slow job NOT killed, detached into independent background with rebase guard flag
  assert.equal(slowJob.status, 'running')
  assert.equal(slowJob.batchBarrierId, null)
  assert.equal(slowJob.requiresRebaseBeforeMerge, true)
  assert.equal(slowJob.detachedFromBarrierId, 'bar_e2e')

  // Later, slow Claude finally finishes -> independent wakeup MUST carry mandatory rebase guard!
  slowJob.status = 'done'
  slowJob.pill.elapsedMs = 25 * 60 * 1000
  slowJob.pill.output = 'Refactored module on isolated branch.'
  activeJobs.delete('j_slow')
  plane.triggerAsyncJobWakeup(slowJob, { ok: true, exitCode: 0, output: 'Refactored module on isolated branch.' })
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(wakeupCalls.length, 2)
  assert.match(wakeupCalls[1].text, /慢尾剥离回合 · 合并前必做 Rebase 门禁/)
  assert.match(buildDetachedStragglerRebaseGuard(slowJob), /严禁直接盲合进 `main`/)
})

test('v14.2: routing policy persists fastLaneReserve and Freehand prompt includes anti-monolith guidance', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v142-pol-'))
  const polPath = path.join(tmpDir, 'policy.json')
  try {
    const def = loadRoutingPolicy(polPath)
    assert.equal(def.maxConcurrentWorkers, 4)
    assert.equal(def.fastLaneReserve, DEFAULT_FAST_LANE_RESERVE)
    saveRoutingPolicy({ maxConcurrentWorkers: 5, fastLaneReserve: 2 }, polPath)
    const reloaded = loadRoutingPolicy(polPath)
    assert.equal(reloaded.maxConcurrentWorkers, 5)
    assert.equal(reloaded.fastLaneReserve, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  const prompt = buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/tmp/Conductor',
    memoryFile: '/tmp/mem.md',
    scratchDir: '/tmp/scratch'
  })
  assert.match(prompt, /anti-straggler/i)
  assert.match(prompt, /NEVER bundle edit \+ full slow test suite \+ merge\/push/i)
})
