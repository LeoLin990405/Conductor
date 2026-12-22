/**
 * tests/v124-batch-barrier-wakeup.test.mjs — Conductor v12.4 Batch Barrier Wakeup Tests
 *
 * Verifies:
 *   1. Pure `batch-wakeup-barrier.mjs` state machine:
 *      - 3-worker barrier settles incrementally and releases once on final sibling
 *      - Idempotent duplicate settlements (before & after release) never double-release
 *      - `dropJobFromBarrier` releases cleanly without deadlock on cancellation / pre-spawn failure
 *      - `clearThreadBarriers` & `getThreadActiveBarriers` clean up per-thread without leaks
 *      - `buildBarrierConsolidatedWakeupPrompt` stays strictly <= 4200 chars with all worker facts
 *   2. `createAsyncJobPlane` integration:
 *      - 3-worker barrier batch (2 done + 1 failed) wakes Brain EXACTLY ONCE, increments
 *        `consecutiveWakeupsByThread` by 1, invalidates failed worker's `stickyRoutes` IMMEDIATELY
 *        while sibling is still running, and passes consolidated prompt + End-of-Run manifest
 *      - Default `each` mode (no `batchBarrierId`) preserves per-job wakeup backward compatibility
 *      - Single-job cancel inside 2-worker barrier never deadlocks (cancel-before-done, done-then-cancel, both-cancelled)
 *      - `cancelAllJobs` clears all active barriers cleanly
 *      - Pre-spawn synchronous failure drops failed job from barrier cleanly
 *   3. End-to-end `createSupervisorChatManager` integration with `wakeupPolicy: "barrier"`
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createAsyncJobPlane } from '../worker/orchestrator/async-job-plane.mjs'
import {
  MAX_BARRIER_WAKEUP_PROMPT_CHARS,
  buildBarrierConsolidatedWakeupPrompt,
  createBatchBarrierId,
  createBatchWakeupBarrierStore,
  resolveActionBatchGroupId,
  resolveActionWakeupPolicy,
  spawnAsyncBatchWithOptionalBarrier
} from '../worker/orchestrator/batch-wakeup-barrier.mjs'
import { createTurnExecutor, createTurnStepDispatcher } from '../worker/orchestrator/turn-executor.mjs'

function makeTmpDir(prefix = 'cond-v124-barrier-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeFakeScheduler() {
  return {
    registerJob: () => {},
    markJobSpawned: () => {},
    handleJobSettled: (_job, res) => ({ kind: res?.ok ? 'job.completed' : 'job.failed' }),
    getJobLastAliveAt: () => null,
    refreshCursor: () => {}
  }
}

function makeAsyncPlaneHarness({ threadOverrides = {}, autoContinue = true } = {}) {
  const thread = {
    id: 'th_barrier_1',
    title: 'Barrier Test Thread',
    brainId: 'deepseek-flash',
    targetHost: 'local',
    worktreeSelector: 'path:/tmp/demo-repo',
    worktreePath: '/tmp/demo-repo',
    worktreeName: 'DemoRepo · main',
    messages: [{ id: 'm_u_1', role: 'user', content: '并行跑 3 个切片' }],
    stickyRoutes: {
      implement: { agentId: 'codex', vendor: 'openai', setAt: Date.now() },
      review: { agentId: 'claude', vendor: 'anthropic', setAt: Date.now() }
    },
    updatedAt: Date.now(),
    ...threadOverrides
  }
  let threads = [thread]
  const events = []
  const wakeupTurns = []
  const enqueueCalls = []
  const persistCalls = []
  const activeAborts = new Map()
  const activeJobs = new Map()
  const consecutiveWakeupsByThread = new Map()
  const consecutiveFailedWakeupsByThread = new Map()
  const scheduler = makeFakeScheduler()

  const plane = createAsyncJobPlane({
    getThreads: () => threads,
    setThreads: (next) => {
      threads = next
    },
    isStopped: () => false,
    getSnapshot: (tid) => ({ threadId: tid || thread.id, activeJobs: Array.from(activeJobs.values()) }),
    persistAndNotify: () => persistCalls.push(Date.now()),
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev }),
    superAgent: {
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt_1', path: '/tmp/demo-repo', displayName: 'DemoRepo · main' }],
        policy: { decisionHarness: { supervision: 'off' } }
      })
    },
    resolvePolicyForWorktree: (pol) => pol || {},
    resolveWorktreeInfo: () => ({ id: 'wt_1', path: '/tmp/demo-repo', displayName: 'DemoRepo · main' }),
    isThreadAutoContinueEnabled: () => autoContinue,
    enqueueThreadBrainTurn: (tid, fn) => {
      enqueueCalls.push(tid)
      return Promise.resolve().then(() => fn())
    },
    getEventScheduler: () => scheduler,
    getRunTurnInBackground: () => async (liveThread, wakeupPrompt, wakeupMsg, opts) => {
      wakeupTurns.push({ threadId: liveThread.id, wakeupPrompt, wakeupMsg, opts })
      wakeupMsg.status = 'done'
      wakeupMsg.content = '汇总完成'
    },
    onTriggerWakeup: null,
    activeAborts,
    activeJobs,
    consecutiveWakeupsByThread,
    consecutiveFailedWakeupsByThread,
    DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 5,
    MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
    SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
    fetchImpl: async () => ({ ok: true, json: async () => ({}) })
  })

  return {
    plane,
    getThread: () => threads[0],
    events,
    wakeupTurns,
    enqueueCalls,
    persistCalls,
    activeJobs,
    consecutiveWakeupsByThread,
    consecutiveFailedWakeupsByThread
  }
}

// ---------------------------------------------------------------------------
// 1. Pure `batch-wakeup-barrier.mjs` unit tests
// ---------------------------------------------------------------------------

test('batch-wakeup-barrier: id format, wakeupPolicy recognition, and 3-worker barrier settlement lifecycle', () => {
  const bid = createBatchBarrierId()
  assert.match(bid, /^bar_[0-9a-f]{10}$/)

  assert.equal(resolveActionWakeupPolicy({ _wakeupPolicy: 'barrier' }), 'barrier')
  assert.equal(resolveActionWakeupPolicy({ wakeupPolicy: 'barrier' }), 'barrier')
  assert.equal(resolveActionWakeupPolicy({ _structuredSpec: { _wakeupPolicy: 'barrier' } }), 'barrier')
  assert.equal(resolveActionWakeupPolicy({ wakeupPolicy: 'each' }), 'each')
  assert.equal(resolveActionWakeupPolicy({}), null)

  const store = createBatchWakeupBarrierStore()

  // Single-job barrier is ignored (< 2 workers)
  const single = store.registerBatchBarrier({ barrierId: 'bar_single0001', threadId: 'th_1', jobIds: ['job_only'] })
  assert.equal(single.barrierId, null)
  assert.equal(single.expectedCount, 0)
  assert.equal(store.getThreadActiveBarriers('th_1').length, 0)

  // Register 3-worker barrier
  const reg = store.registerBatchBarrier({
    barrierId: bid,
    threadId: 'th_1',
    turnId: 'm_a_1',
    jobIds: ['job_1', 'job_2', 'job_3'],
    worktreePath: '/tmp/repo'
  })
  assert.equal(reg.barrierId, bid)
  assert.equal(reg.expectedCount, 3)
  assert.equal(store.getThreadActiveBarriers('th_1').length, 1)

  // Worker 1 done -> ready: false, remainingCount: 2
  const s1 = store.recordBarrierJobSettlement({
    barrierId: bid,
    jobId: 'job_1',
    status: 'done',
    title: '切片一：后端接口',
    agentLabel: 'Codex',
    modelUsed: 'gpt-5.4',
    elapsedSec: 12,
    outputFilePath: '/tmp/scratch/s1.md',
    excerpt: '接口与测试全部通过'
  })
  assert.equal(s1.handled, true)
  assert.equal(s1.ready, false)
  assert.equal(s1.settledCount, 1)
  assert.equal(s1.expectedCount, 3)
  assert.equal(s1.remainingCount, 2)

  // Duplicate settlement on job_1 is idempotent and ignored
  const s1Dup = store.recordBarrierJobSettlement({
    barrierId: bid,
    jobId: 'job_1',
    status: 'done',
    title: '切片一：后端接口'
  })
  assert.equal(s1Dup.handled, false)
  assert.equal(s1Dup.ready, false)
  assert.equal(s1Dup.alreadySettled, true)

  // Worker 2 failed -> ready: false, remainingCount: 1
  const s2 = store.recordBarrierJobSettlement({
    barrierId: bid,
    jobId: 'job_2',
    status: 'failed',
    title: '切片二：前端面板',
    agentLabel: 'Claude',
    modelUsed: 'claude-opus',
    elapsedSec: 9,
    logPath: '/tmp/scratch/step-2.log',
    error: 'exit 1: typecheck failed',
    excerpt: 'Property barrierId missing'
  })
  assert.equal(s2.handled, true)
  assert.equal(s2.ready, false)
  assert.equal(s2.settledCount, 2)
  assert.equal(s2.remainingCount, 1)

  // Worker 3 done -> ready: true with all 3 entries in deterministic order!
  const s3 = store.recordBarrierJobSettlement({
    barrierId: bid,
    jobId: 'job_3',
    status: 'done',
    title: '切片三：回归单测',
    agentLabel: 'GLM-5.3',
    elapsedSec: 15,
    digestPath: '/tmp/scratch/digest-3.md',
    excerpt: '18 tests passed'
  })
  assert.equal(s3.handled, true)
  assert.equal(s3.ready, true)
  assert.equal(s3.settledCount, 3)
  assert.equal(s3.expectedCount, 3)
  assert.equal(s3.remainingCount, 0)
  assert.equal(s3.entries.length, 3)
  assert.deepEqual(
    s3.entries.map((e) => [e.jobId, e.status]),
    [
      ['job_1', 'done'],
      ['job_2', 'failed'],
      ['job_3', 'done']
    ]
  )
  assert.equal(store.getThreadActiveBarriers('th_1').length, 0, 'released barrier must be removed from active map')

  // Duplicate settlement AFTER release never double-releases
  const s3Dup = store.recordBarrierJobSettlement({
    barrierId: bid,
    jobId: 'job_3',
    status: 'done'
  })
  assert.equal(s3Dup.handled, false)
  assert.equal(s3Dup.ready, false)
  assert.equal(s3Dup.alreadySettled, true)
})

test('batch-wakeup-barrier: dropJobFromBarrier releases cleanly without deadlock & clearThreadBarriers isolates threads', () => {
  const store = createBatchWakeupBarrierStore()
  store.registerBatchBarrier({ barrierId: 'bar_drop000001', threadId: 'th_a', jobIds: ['j1', 'j2'] })
  store.registerBatchBarrier({ barrierId: 'bar_keep000002', threadId: 'th_b', jobIds: ['k1', 'k2'] })

  const r1 = store.recordBarrierJobSettlement({ barrierId: 'bar_drop000001', jobId: 'j1', status: 'done', title: 'Job 1' })
  assert.equal(r1.ready, false)

  // Last pending sibling cancelled -> drops and releases barrier immediately
  const drop = store.dropJobFromBarrier({ barrierId: 'bar_drop000001', jobId: 'j2', reason: 'user_cancelled', title: 'Job 2' })
  assert.equal(drop.handled, true)
  assert.equal(drop.ready, true)
  assert.equal(drop.remainingCount, 0)
  assert.deepEqual(
    drop.entries.map((e) => [e.jobId, e.status, e.error]),
    [
      ['j1', 'done', null],
      ['j2', 'cancelled', 'user_cancelled']
    ]
  )
  assert.equal(store.getThreadActiveBarriers('th_a').length, 0)

  // Thread B barrier unaffected until clearThreadBarriers('th_b')
  assert.equal(store.getThreadActiveBarriers('th_b').length, 1)
  assert.equal(store.clearThreadBarriers('th_b'), 1)
  assert.equal(store.getThreadActiveBarriers('th_b').length, 0)
  assert.equal(store.clearThreadBarriers('th_b'), 0)
})

test('batch-wakeup-barrier: buildBarrierConsolidatedWakeupPrompt is strictly <= 4200 chars and lists all workers', () => {
  const hugeEntries = Array.from({ length: 8 }, (_, idx) => ({
    jobId: `job_${idx + 1}`,
    status: idx === 2 ? 'failed' : idx === 5 ? 'cancelled' : 'done',
    title: `并行切片 #${idx + 1}`,
    agentLabel: `Worker-${idx + 1}`,
    modelUsed: `model-v${idx + 1}`,
    elapsedSec: 10 + idx,
    outputFilePath: `/tmp/scratch/out_${idx + 1}.md`,
    digestPath: `/tmp/scratch/digest_${idx + 1}.md`,
    logPath: `/tmp/scratch/step_${idx + 1}.log`,
    error: idx === 2 ? 'assertion failure in module X' : null,
    excerpt: `Long detail line for slice ${idx + 1}: `.repeat(120)
  }))

  const prompt = buildBarrierConsolidatedWakeupPrompt({
    entries: hugeEntries,
    threadId: 'th_big',
    barrierId: 'bar_0123456789'
  })
  assert.ok(prompt.startsWith('[异步完成唤醒][批量全员完成]'))
  assert.ok(prompt.length <= MAX_BARRIER_WAKEUP_PROMPT_CHARS, `expected <= 4200 chars, got ${prompt.length}`)
  for (let i = 1; i <= 8; i += 1) {
    assert.match(prompt, new RegExp(`并行切片 #${i}`))
    assert.match(prompt, new RegExp(`out_${i}\\.md`))
  }
  assert.match(prompt, /\[failed\]/)
  assert.match(prompt, /\[cancelled\]/)
  assert.match(prompt, /assertion failure in module X/)
})

// ---------------------------------------------------------------------------
// 2. `createAsyncJobPlane` integration tests
// ---------------------------------------------------------------------------

test('async-job-plane: 3-worker barrier (2 done + 1 failed) wakes Brain ONCE, increments wakeCount by 1, invalidates sticky route immediately', async () => {
  const h = makeAsyncPlaneHarness()
  const { plane, getThread, events, wakeupTurns, enqueueCalls, consecutiveWakeupsByThread } = h
  const th = getThread()
  const barrierId = 'bar_aabbccddee'

  plane.registerBatchBarrier({
    barrierId,
    threadId: th.id,
    turnId: 'm_a_turn1',
    jobIds: ['job_b1', 'job_b2', 'job_b3'],
    worktreePath: th.worktreePath
  })

  const makeJob = (id, title, role, agentId, status, extraPill = {}) => ({
    id,
    threadId: th.id,
    turnId: 'm_a_turn1',
    batchBarrierId: barrierId,
    status,
    worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
    act: { command: `sa-worker --agent ${agentId} --role ${role} "${title}"`, _resolvedAgent: agentId },
    pill: {
      key: `fh_${id}`,
      jobId: id,
      role: 'worker',
      title,
      agentId,
      agentLabel: agentId,
      modelUsed: `${agentId}-pro`,
      status,
      elapsedMs: 14000,
      output: `${title} summary output`,
      ...extraPill
    }
  })

  const j1 = makeJob('job_b1', '切片A', 'review', 'claude', 'done', {
    outputFilePath: '/tmp/scratch/a.md',
    digestPath: '/tmp/scratch/a-digest.md'
  })
  const j2 = makeJob('job_b2', '切片B', 'implement', 'codex', 'failed', {
    error: 'test suite failed with exit 1',
    logPath: '/tmp/scratch/b.log'
  })
  const j3 = makeJob('job_b3', '切片C', 'research', 'glm-53', 'done', {
    outputFilePath: '/tmp/scratch/c.md'
  })

  // 1) Worker 1 finishes -> held at barrier, Brain NOT woken
  plane.triggerAsyncJobWakeup(j1, { ok: true, exitCode: 0 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(enqueueCalls.length, 0)
  assert.equal(consecutiveWakeupsByThread.get(th.id) || 0, 0)
  assert.equal(th.stickyRoutes.implement?.agentId, 'codex')

  // 2) Worker 2 fails -> STILL held at barrier, BUT stickyRoutes.implement MUST be invalidated IMMEDIATELY!
  plane.triggerAsyncJobWakeup(j2, { ok: false, exitCode: 1, error: 'test suite failed with exit 1' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(enqueueCalls.length, 0, 'Brain must NOT wake while job_b3 is still running')
  assert.equal(consecutiveWakeupsByThread.get(th.id) || 0, 0)
  assert.equal(th.stickyRoutes.implement, undefined, 'failed worker session-sticky route MUST be invalidated immediately')
  assert.equal(th.stickyRoutes.review?.agentId, 'claude', 'healthy sibling sticky route remains intact')

  // 3) Worker 3 finishes -> barrier releases and wakes Brain EXACTLY ONCE!
  plane.triggerAsyncJobWakeup(j3, { ok: true, exitCode: 0 })
  await new Promise((r) => setTimeout(r, 30))

  assert.equal(enqueueCalls.length, 1, 'Brain wakeup callback must fire EXACTLY ONCE for 3-worker barrier')
  assert.equal(wakeupTurns.length, 1)
  assert.equal(consecutiveWakeupsByThread.get(th.id), 1, 'consecutiveWakeupsByThread must increment by 1 (not 3)')
  assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)

  const prompt = wakeupTurns[0].wakeupPrompt
  assert.match(prompt, /\[异步完成唤醒\]\[批量全员完成\]/)
  assert.match(prompt, /切片A/)
  assert.match(prompt, /切片B/)
  assert.match(prompt, /切片C/)
  assert.match(prompt, /\[done\]/)
  assert.match(prompt, /\[failed\]/)
  assert.match(prompt, /test suite failed with exit 1/)
  assert.match(prompt, /\/tmp\/scratch\/a\.md/)
  assert.match(prompt, /\/tmp\/scratch\/b\.log/)
  assert.match(prompt, /\/tmp\/scratch\/c\.md/)

  const waitingEvents = events.filter((e) => e.type === 'batch.barrier_waiting')
  const releasedEvents = events.filter((e) => e.type === 'batch.barrier_released')
  assert.equal(waitingEvents.length, 2)
  assert.equal(releasedEvents.length, 1)
})

test('async-job-plane: default each mode (no batchBarrierId) remains 100% backward compatible and wakes on every job', async () => {
  const h = makeAsyncPlaneHarness()
  const { plane, getThread, enqueueCalls, wakeupTurns, consecutiveWakeupsByThread } = h
  const th = getThread()

  for (const idx of [1, 2, 3]) {
    plane.triggerAsyncJobWakeup(
      {
        id: `job_each_${idx}`,
        threadId: th.id,
        turnId: 'm_a_each',
        status: 'done',
        worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
        act: { command: `sa-worker --role research "item ${idx}"` },
        pill: { key: `fh_e_${idx}`, title: `独立任务 ${idx}`, agentId: 'glm-53', agentLabel: 'GLM', status: 'done', elapsedMs: 3000, output: `out ${idx}` }
      },
      { ok: true, exitCode: 0 }
    )
  }
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(enqueueCalls.length, 3)
  assert.equal(wakeupTurns.length, 3)
  assert.equal(consecutiveWakeupsByThread.get(th.id), 3)
})

test('async-job-plane: single-job cancel inside 2-worker barrier never deadlocks (both orders) and cancelAllJobs clears barriers', async () => {
  // Case A: job1 finishes first, then job2 is cancelled -> consolidated wakeup fires ONCE with [done, cancelled]
  {
    const h = makeAsyncPlaneHarness()
    const { plane, getThread, activeJobs, enqueueCalls, wakeupTurns } = h
    const th = getThread()
    const bid = 'bar_cancel_a01'
    plane.registerBatchBarrier({ barrierId: bid, threadId: th.id, turnId: 'm_1', jobIds: ['ja_1', 'ja_2'] })

    const job2 = {
      id: 'ja_2',
      threadId: th.id,
      turnId: 'm_1',
      pillKey: 'fh_2',
      batchBarrierId: bid,
      status: 'running',
      abortController: new AbortController(),
      worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
      pill: { key: 'fh_2', title: '被取消切片', agentId: 'claude', agentLabel: 'Claude', status: 'working', elapsedMs: 2000 }
    }
    activeJobs.set(job2.id, job2)

    plane.triggerAsyncJobWakeup(
      {
        id: 'ja_1',
        threadId: th.id,
        turnId: 'm_1',
        batchBarrierId: bid,
        status: 'done',
        worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
        pill: { key: 'fh_1', title: '已完成切片', agentId: 'codex', agentLabel: 'Codex', status: 'done', elapsedMs: 5000, output: 'all good' }
      },
      { ok: true, exitCode: 0 }
    )
    assert.equal(enqueueCalls.length, 0)

    const cancelRes = plane.cancelJob('ja_2')
    assert.equal(cancelRes.ok, true)
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(enqueueCalls.length, 1, 'cancelling last pending sibling must release waiting finished sibling')
    assert.equal(wakeupTurns.length, 1)
    assert.match(wakeupTurns[0].wakeupPrompt, /已完成切片/)
    assert.match(wakeupTurns[0].wakeupPrompt, /被取消切片/)
    assert.match(wakeupTurns[0].wakeupPrompt, /\[cancelled\]/)
    assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)
  }

  // Case B: job1 cancelled while job2 runs, then job2 finishes -> consolidated wakeup fires ONCE
  {
    const h = makeAsyncPlaneHarness()
    const { plane, getThread, activeJobs, enqueueCalls, wakeupTurns } = h
    const th = getThread()
    const bid = 'bar_cancel_b02'
    plane.registerBatchBarrier({ barrierId: bid, threadId: th.id, turnId: 'm_2', jobIds: ['jb_1', 'jb_2'] })

    const job1 = {
      id: 'jb_1',
      threadId: th.id,
      turnId: 'm_2',
      pillKey: 'fh_1',
      batchBarrierId: bid,
      status: 'running',
      abortController: new AbortController(),
      worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
      pill: { key: 'fh_1', title: '先取消的切片', agentId: 'claude', agentLabel: 'Claude', status: 'working', elapsedMs: 1000 }
    }
    activeJobs.set(job1.id, job1)

    plane.cancelJob('jb_1')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(enqueueCalls.length, 0, 'cancelling 1 of 2 while sibling runs must NOT wake early')

    plane.triggerAsyncJobWakeup(
      {
        id: 'jb_2',
        threadId: th.id,
        turnId: 'm_2',
        batchBarrierId: bid,
        status: 'done',
        worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
        pill: { key: 'fh_2', title: '后完成的切片', agentId: 'codex', agentLabel: 'Codex', status: 'done', elapsedMs: 4000, output: 'done ok' }
      },
      { ok: true, exitCode: 0 }
    )
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(enqueueCalls.length, 1)
    assert.match(wakeupTurns[0].wakeupPrompt, /先取消的切片/)
    assert.match(wakeupTurns[0].wakeupPrompt, /后完成的切片/)
    assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)
  }

  // Case C: cancelAllJobs clears active barriers cleanly with zero spurious wakeup
  {
    const h = makeAsyncPlaneHarness()
    const { plane, getThread, activeJobs, enqueueCalls } = h
    const th = getThread()
    const bid = 'bar_cancel_all3'
    plane.registerBatchBarrier({ barrierId: bid, threadId: th.id, turnId: 'm_3', jobIds: ['jc_1', 'jc_2'] })
    for (const id of ['jc_1', 'jc_2']) {
      activeJobs.set(id, {
        id,
        threadId: th.id,
        turnId: 'm_3',
        batchBarrierId: bid,
        status: 'running',
        abortController: new AbortController(),
        pill: { key: id, title: id, status: 'working' }
      })
    }
    assert.equal(plane.getThreadActiveBarriers(th.id).length, 1)
    const res = plane.cancelAllJobs(th.id)
    assert.equal(res.ok, true)
    assert.equal(res.cancelledCount, 2)
    assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(enqueueCalls.length, 0)
  }
})

test('spawnAsyncBatchWithOptionalBarrier: pre-spawn failure drops failed job from barrier so siblings never deadlock', async () => {
  const h = makeAsyncPlaneHarness()
  const { plane, getThread, events, enqueueCalls, wakeupTurns } = h
  const th = getThread()

  const resolvers = new Map()
  const entries = [1, 2, 3].map((idx) => ({
    act: { command: `sa-worker --role research "slice-${idx}"`, _wakeupPolicy: 'barrier' },
    meta: { isWorker: true, isFleet: false },
    pill: { key: `fh_1_${idx}`, title: `切片 ${idx}`, agentId: 'glm-53', agentLabel: 'GLM', status: 'working' }
  }))

  let spawnCallCount = 0
  const wrappedSpawn = (entry, runOneEntryFn, opts) => {
    spawnCallCount += 1
    if (spawnCallCount === 2) {
      throw new Error('simulated pre-spawn setup failure')
    }
    return plane.spawnAsyncBackgroundJob(entry, runOneEntryFn, opts)
  }
  wrappedSpawn.registerBatchBarrier = plane.registerBatchBarrier
  wrappedSpawn.failPreSpawnJobInBarrier = plane.failPreSpawnJobInBarrier
  wrappedSpawn.dropJobFromBarrier = plane.dropJobFromBarrier

  const runOneEntry = async (entry) => {
    const res = await new Promise((resolve) => {
      resolvers.set(entry.pill.key, resolve)
    })
    entry.pill.status = res.ok ? 'done' : 'failed'
    entry.pill.output = res.output || ''
    entry.pill.elapsedMs = 2000
    return { act: entry.act, pill: entry.pill, res }
  }

  const { spawnedJobs, barrierId, preSpawnFailures, allPreSpawnFailed } = spawnAsyncBatchWithOptionalBarrier({
    asyncEntries: entries,
    isParallelBatch: true,
    runOneEntry,
    spawnAsyncBackgroundJob: wrappedSpawn,
    thread: th,
    assistantMsg: { id: 'm_pre_1' },
    worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
    brainId: th.brainId,
    targetHost: 'local',
    ws: { scratchDir: '/tmp' },
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev })
  })

  assert.match(barrierId, /^bar_[0-9a-f]{10}$/)
  assert.equal(spawnedJobs.length, 2, '2 of 3 entries spawned while entry 2 failed pre-spawn')
  assert.equal(preSpawnFailures.length, 1)
  assert.equal(allPreSpawnFailed, false)
  assert.equal(entries[1].pill.status, 'failed')
  assert.equal(events.some((e) => e.type === 'batch.barrier_registered'), true)

  // Finish entry 1 -> still waiting on entry 3
  resolvers.get('fh_1_1')({ ok: true, exitCode: 0, output: 'slice 1 ok' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(enqueueCalls.length, 0)

  // Finish entry 3 -> barrier releases with entry 1 (done), entry 2 (failed pre-spawn, NOT cancelled), entry 3 (done)
  resolvers.get('fh_1_3')({ ok: true, exitCode: 0, output: 'slice 3 ok' })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(enqueueCalls.length, 1)
  assert.equal(wakeupTurns.length, 1)
  assert.match(wakeupTurns[0].wakeupPrompt, /done=2, failed=1, cancelled=0/)
  assert.match(wakeupTurns[0].wakeupPrompt, /\[failed\].*切片 2/)
  assert.doesNotMatch(wakeupTurns[0].wakeupPrompt, /\[cancelled\]/)
  assert.match(wakeupTurns[0].wakeupPrompt, /simulated pre-spawn setup failure/)
  assert.match(wakeupTurns[0].wakeupPrompt, /切片 1/)
  assert.match(wakeupTurns[0].wakeupPrompt, /切片 3/)
  assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)
})

// ---------------------------------------------------------------------------
// 3. End-to-end `turn-executor` -> `turn-step-dispatcher` -> `batch-wakeup-barrier` -> `async-job-plane` test
// ---------------------------------------------------------------------------

test('e2e pipeline: turn-executor preserves _wakeupPolicy="barrier" on dispatch_worker, turn-step-dispatcher registers barrier, async-job-plane wakes Brain ONCE', async () => {
  const tmp = makeTmpDir('cond-v124-e2e-')
  const repoDir = path.join(tmp, 'DemoBarrierApp')
  const threadsBaseDir = path.join(tmp, 'threads')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# DemoBarrierApp\n')

  const resolvers = new Map()
  const events = []
  const wakeupPrompts = []
  const enqueueCalls = []
  const activeAborts = new Map()
  const activeJobs = new Map()
  const consecutiveWakeupsByThread = new Map()
  const consecutiveFailedWakeupsByThread = new Map()
  const pendingDispatches = new Map()
  const scheduler = makeFakeScheduler()

  const thread = {
    id: 'th_e2e_barrier',
    title: 'E2E Barrier Thread',
    brainId: 'deepseek-flash',
    targetHost: 'local',
    worktreeSelector: `path:${repoDir}`,
    worktreePath: repoDir,
    worktreeName: 'DemoBarrierApp · main',
    asyncWorkers: true,
    autoContinueOnWakeup: true,
    messages: [{ id: 'm_u_e2e', role: 'user', content: '并行跑三个 barrier 切片' }],
    stickyRoutes: {},
    updatedAt: Date.now()
  }
  let threads = [thread]
  const worktreeInfo = { id: 'wt-b1', path: repoDir, displayName: 'DemoBarrierApp · main', folderName: 'DemoBarrierApp', remoteRepoName: 'DemoBarrierApp' }
  const superAgent = {
    getSnapshot: () => ({
      roster: [
        { id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['implement', 'research', 'review'] }
      ],
      worktrees: [worktreeInfo],
      projects: [],
      policy: { confirmBeforeDispatch: 'off', decisionHarness: { contextReadiness: 'off', guard: 'off', supervision: 'off', grounding: 'off' } },
      circuitBreaker: { tripped: false }
    })
  }

  let runTurnRef = null
  const plane = createAsyncJobPlane({
    getThreads: () => threads,
    setThreads: (next) => {
      threads = next
    },
    isStopped: () => false,
    getSnapshot: () => ({ activeJobs: Array.from(activeJobs.values()) }),
    persistAndNotify: () => {},
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev }),
    superAgent,
    resolvePolicyForWorktree: (pol) => pol || {},
    resolveWorktreeInfo: () => worktreeInfo,
    isThreadAutoContinueEnabled: () => true,
    enqueueThreadBrainTurn: (tid, fn) => {
      enqueueCalls.push(tid)
      return Promise.resolve().then(() => fn())
    },
    getEventScheduler: () => scheduler,
    getRunTurnInBackground: () => async (liveThread, wakeupPrompt, wakeupMsg) => {
      wakeupPrompts.push(wakeupPrompt)
      wakeupMsg.status = 'done'
      wakeupMsg.content = '三个 barrier 切片已全员汇总完毕。'
      void runTurnRef
    },
    onTriggerWakeup: null,
    activeAborts,
    activeJobs,
    consecutiveWakeupsByThread,
    consecutiveFailedWakeupsByThread,
    DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 5,
    MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
    SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
    fetchImpl: async () => ({ ok: true, json: async () => ({}) })
  })

  const executor = createTurnExecutor({
    threadsBaseDir,
    superAgent,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    headlessRunner: async () => ({ ok: true, output: '' }),
    bashRunner: async ({ command }) => {
      const m = command.match(/slice-(one|two|three)/)
      const key = m ? m[1] : 'unknown'
      return await new Promise((resolve) => {
        resolvers.set(key, resolve)
      })
    },
    diffStatReader: async () => '',
    workspaceBriefReader: () => '',
    effectiveMemfwRecaller: null,
    effectiveSkillHubRecaller: null,
    memfwVaultRoot: path.join(tmp, 'memfw'),
    experiencePath: path.join(tmp, 'exp.jsonl'),
    playbookPath: path.join(tmp, 'playbook.json'),
    resolvedHarnessProfilesDir: path.join(tmp, 'harness'),
    decisionRunner: async () => null,
    deepseekUrl: 'http://127.0.0.1:0/unused',
    resolvePolicyForWorktree: (pol) => pol || {},
    activeAborts,
    recordInfraCooldown: () => {},
    getActiveInfraCooldowns: () => ({}),
    isThreadAsyncEnabled: () => true,
    isThreadAlive: () => true,
    buildLiveJobsContextBlock: plane.buildLiveJobsContextBlock,
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev }),
    pendingDispatches,
    addActiveExtender: () => {},
    removeActiveExtender: () => {},
    emitDelta: () => {},
    persistAndNotify: () => {},
    notifyLive: () => {},
    schedulePersist: () => {},
    getEventScheduler: () => scheduler,
    // Wired identically to supervisor-chat.mjs: ONLY passes asyncPlane.spawnAsyncBackgroundJob!
    spawnAsyncBackgroundJob: plane.spawnAsyncBackgroundJob,
    callSupervisorBrain: async () => JSON.stringify({ action: 'reply', content: '已并行派发 3 个 barrier 切片。' }),
    SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
    getMemProposalHandlers: () => ({ attachTurnMemoryProposals: async () => null }),
    searchMemfw: async () => [],
    getSnapshot: () => ({})
  })
  runTurnRef = executor.runTurnInBackground

  try {
    const assistantMsg = {
      id: 'm_a_e2e_1',
      role: 'assistant',
      status: 'thinking',
      delegations: [],
      content: '',
      createdAt: Date.now()
    }
    thread.messages.push(assistantMsg)

    // Simulate Lane 1's expanded dispatch_batch actions carrying `_wakeupPolicy: 'barrier'`
    // plus a direct `wakeupPolicy: 'barrier'` action to verify BOTH shapes are preserved!
    await executor.runTurnInBackground(thread, '并行跑三个 barrier 切片', assistantMsg, {
      worktreeInfo,
      brainId: 'deepseek-flash',
      targetHost: 'local',
      signal: new AbortController().signal,
      resumeState: {
        step: 1,
        maxSteps: 4,
        startedAt: Date.now(),
        loopMessages: [{ role: 'user', content: '并行跑三个 barrier 切片' }],
        approvedBashActions: [
          { action: 'dispatch_worker', role: 'research', mode: 'plan', effort: 'low', agent: 'glm-53', label: '切片一', brief: 'slice-one', _wakeupPolicy: 'barrier' },
          { action: 'dispatch_worker', role: 'research', mode: 'plan', effort: 'low', agent: 'glm-53', label: '切片二', brief: 'slice-two', wakeupPolicy: 'barrier' },
          { action: 'bash', command: 'sa-worker --agent glm-53 --role research --effort low "slice-three"', label: '切片三', _wakeupPolicy: 'barrier' }
        ]
      }
    })

    for (let i = 0; i < 60; i += 1) {
      if (resolvers.size === 3) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(activeJobs.size, 3)
    assert.equal(resolvers.size, 3)
    assert.equal(plane.getThreadActiveBarriers(thread.id).length, 1, 'barrier must be registered before spawning')
    assert.equal(events.some((e) => e.type === 'batch.barrier_registered'), true)

    // Finish slice-one (done) & slice-two (failed) -> Brain MUST stay silent!
    resolvers.get('one')({ ok: true, exitCode: 0, output: 'slice one passed', elapsedMs: 1200 })
    resolvers.get('two')({ ok: false, exitCode: 1, output: 'slice two err', error: 'exit 1: boom', elapsedMs: 900 })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(enqueueCalls.length, 0, 'Brain must stay silent until slice-three settles')
    assert.equal(wakeupPrompts.length, 0)
    assert.equal(events.filter((e) => e.type === 'batch.barrier_waiting').length, 2)

    // Finish slice-three -> Brain wakes EXACTLY ONCE with consolidated barrier prompt + End-of-Run Manifest!
    resolvers.get('three')({ ok: true, exitCode: 0, output: 'slice three passed', elapsedMs: 1500 })
    for (let i = 0; i < 60; i += 1) {
      if (wakeupPrompts.length >= 1) break
      await new Promise((r) => setTimeout(r, 20))
    }
    await new Promise((r) => setTimeout(r, 40))

    assert.equal(enqueueCalls.length, 1, 'Brain must be woken EXACTLY ONCE for the 3-worker barrier batch')
    assert.equal(wakeupPrompts.length, 1)
    assert.equal(consecutiveWakeupsByThread.get(thread.id), 1)
    assert.equal(plane.getThreadActiveBarriers(thread.id).length, 0)
    assert.equal(events.filter((e) => e.type === 'batch.barrier_released').length, 1)

    assert.match(wakeupPrompts[0], /\[异步完成唤醒\]\[批量全员完成\]/)
    assert.match(wakeupPrompts[0], /切片一/)
    assert.match(wakeupPrompts[0], /切片二/)
    assert.match(wakeupPrompts[0], /切片三/)
    assert.match(wakeupPrompts[0], /exit 1: boom/)
    assert.match(wakeupPrompts[0], /End-of-Run Full Manifest/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. P2-02, P2-03, P2-04 Regression Tests
// ---------------------------------------------------------------------------

test('P2-02: two separate 2-worker barrier batches (bg_0 and bg_1) register 2 independent barriers and wake Brain independently', async () => {
  assert.equal(resolveActionBatchGroupId({ batchGroupId: 'bg_0' }), 'bg_0')
  assert.equal(resolveActionBatchGroupId({ _batchGroupId: 'bg_1' }), 'bg_1')
  assert.equal(resolveActionBatchGroupId({}), '__default_barrier__')

  const h = makeAsyncPlaneHarness()
  const { plane, getThread, events, enqueueCalls, wakeupTurns } = h
  const th = getThread()
  const resolvers = new Map()

  const entries = [
    {
      act: { command: 'sa-worker --role research "bg0-a"', wakeupPolicy: 'barrier', batchGroupId: 'bg_0' },
      meta: { isWorker: true, isFleet: false },
      pill: { key: 'fh_bg0_1', title: '批次0-切片A', agentId: 'glm-53', agentLabel: 'GLM', status: 'working' }
    },
    {
      act: { command: 'sa-worker --role research "bg0-b"', wakeupPolicy: 'barrier', batchGroupId: 'bg_0' },
      meta: { isWorker: true, isFleet: false },
      pill: { key: 'fh_bg0_2', title: '批次0-切片B', agentId: 'codex', agentLabel: 'Codex', status: 'working' }
    },
    {
      act: { command: 'sa-worker --role research "bg1-a"', wakeupPolicy: 'barrier', batchGroupId: 'bg_1' },
      meta: { isWorker: true, isFleet: false },
      pill: { key: 'fh_bg1_1', title: '批次1-切片A', agentId: 'claude', agentLabel: 'Claude', status: 'working' }
    },
    {
      act: { command: 'sa-worker --role research "bg1-b"', wakeupPolicy: 'barrier', batchGroupId: 'bg_1' },
      meta: { isWorker: true, isFleet: false },
      pill: { key: 'fh_bg1_2', title: '批次1-切片B', agentId: 'gemini', agentLabel: 'Gemini', status: 'working' }
    }
  ]

  const runOneEntry = async (entry) => {
    const res = await new Promise((resolve) => {
      resolvers.set(entry.pill.key, resolve)
    })
    entry.pill.status = res.ok ? 'done' : 'failed'
    entry.pill.output = res.output || ''
    entry.pill.elapsedMs = 1500
    return { act: entry.act, pill: entry.pill, res }
  }

  const spawnRes = spawnAsyncBatchWithOptionalBarrier({
    asyncEntries: entries,
    isParallelBatch: true,
    runOneEntry,
    spawnAsyncBackgroundJob: plane.spawnAsyncBackgroundJob,
    thread: th,
    assistantMsg: { id: 'm_p202_1' },
    worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
    brainId: th.brainId,
    targetHost: 'local',
    ws: { scratchDir: '/tmp' },
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev })
  })

  assert.equal(spawnRes.spawnedJobs.length, 4)
  assert.equal(spawnRes.barrierIds.length, 2, 'must register TWO independent barriers')
  assert.notEqual(spawnRes.barrierIds[0], spawnRes.barrierIds[1])
  assert.equal(spawnRes.spawnedJobs[0].batchBarrierId, spawnRes.barrierIds[0])
  assert.equal(spawnRes.spawnedJobs[1].batchBarrierId, spawnRes.barrierIds[0])
  assert.equal(spawnRes.spawnedJobs[2].batchBarrierId, spawnRes.barrierIds[1])
  assert.equal(spawnRes.spawnedJobs[3].batchBarrierId, spawnRes.barrierIds[1])

  const regEvents = events.filter((e) => e.type === 'batch.barrier_registered')
  assert.equal(regEvents.length, 2)
  assert.deepEqual(
    regEvents.map((e) => [e.payload.batchGroupId, e.payload.expectedCount]),
    [
      ['bg_0', 2],
      ['bg_1', 2]
    ]
  )
  assert.equal(plane.getThreadActiveBarriers(th.id).length, 2)

  // Complete bg_0 while bg_1 is STILL running -> bg_0 wakes Brain independently!
  resolvers.get('fh_bg0_1')({ ok: true, exitCode: 0, output: 'bg0-a done' })
  resolvers.get('fh_bg0_2')({ ok: true, exitCode: 0, output: 'bg0-b done' })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(enqueueCalls.length, 1, 'bg_0 must wake Brain independently while bg_1 is still running')
  assert.equal(wakeupTurns.length, 1)
  assert.equal(plane.getThreadActiveBarriers(th.id).length, 1, 'bg_1 barrier must remain active')
  assert.match(wakeupTurns[0].wakeupPrompt, /total=2 \(done=2, failed=0, cancelled=0\)/)
  assert.match(wakeupTurns[0].wakeupPrompt, /批次0-切片A/)
  assert.match(wakeupTurns[0].wakeupPrompt, /批次0-切片B/)
  assert.equal(wakeupTurns[0].wakeupMsg.wakeupBarrierId, spawnRes.barrierIds[0])

  // Complete bg_1 -> bg_1 wakes Brain independently!
  resolvers.get('fh_bg1_1')({ ok: true, exitCode: 0, output: 'bg1-a done' })
  resolvers.get('fh_bg1_2')({ ok: true, exitCode: 0, output: 'bg1-b done' })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(enqueueCalls.length, 2)
  assert.equal(wakeupTurns.length, 2)
  assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)
  assert.match(wakeupTurns[1].wakeupPrompt, /total=2 \(done=2, failed=0, cancelled=0\)/)
  assert.match(wakeupTurns[1].wakeupPrompt, /批次1-切片A/)
  assert.match(wakeupTurns[1].wakeupPrompt, /批次1-切片B/)
  assert.equal(wakeupTurns[1].wakeupMsg.wakeupBarrierId, spawnRes.barrierIds[1])
})

test('P2-02 e2e: turn-executor preserves _batchGroupId across dispatch_worker compilation into separate barriers', async () => {
  const tmp = makeTmpDir('cond-v124-p202-e2e-')
  const repoDir = path.join(tmp, 'DemoTwoGroups')
  const threadsBaseDir = path.join(tmp, 'threads')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# DemoTwoGroups\n')

  const resolvers = new Map()
  const events = []
  const wakeupPrompts = []
  const activeAborts = new Map()
  const activeJobs = new Map()
  const consecutiveWakeupsByThread = new Map()
  const consecutiveFailedWakeupsByThread = new Map()
  const pendingDispatches = new Map()
  const scheduler = makeFakeScheduler()

  const thread = {
    id: 'th_e2e_p202',
    title: 'Two Barrier Groups Thread',
    brainId: 'deepseek-flash',
    targetHost: 'local',
    worktreeSelector: `path:${repoDir}`,
    worktreePath: repoDir,
    worktreeName: 'DemoTwoGroups · main',
    asyncWorkers: true,
    autoContinueOnWakeup: true,
    messages: [{ id: 'm_u_p202', role: 'user', content: '运行两个独立 barrier 批次' }],
    stickyRoutes: {},
    updatedAt: Date.now()
  }
  let threads = [thread]
  const worktreeInfo = { id: 'wt-g2', path: repoDir, displayName: 'DemoTwoGroups · main', folderName: 'DemoTwoGroups', remoteRepoName: 'DemoTwoGroups' }
  const superAgent = {
    getSnapshot: () => ({
      roster: [{ id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['research'] }],
      worktrees: [worktreeInfo],
      projects: [],
      policy: { confirmBeforeDispatch: 'off', decisionHarness: { contextReadiness: 'off', guard: 'off', supervision: 'off', grounding: 'off' } },
      circuitBreaker: { tripped: false }
    })
  }

  const plane = createAsyncJobPlane({
    getThreads: () => threads,
    setThreads: (next) => { threads = next },
    isStopped: () => false,
    getSnapshot: () => ({ activeJobs: Array.from(activeJobs.values()) }),
    persistAndNotify: () => {},
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev }),
    superAgent,
    resolvePolicyForWorktree: (pol) => pol || {},
    resolveWorktreeInfo: () => worktreeInfo,
    isThreadAutoContinueEnabled: () => true,
    enqueueThreadBrainTurn: (_tid, fn) => Promise.resolve().then(() => fn()),
    getEventScheduler: () => scheduler,
    getRunTurnInBackground: () => async (_liveThread, wakeupPrompt, wakeupMsg) => {
      wakeupPrompts.push(wakeupPrompt)
      wakeupMsg.status = 'done'
      wakeupMsg.content = 'done'
    },
    onTriggerWakeup: null,
    activeAborts,
    activeJobs,
    consecutiveWakeupsByThread,
    consecutiveFailedWakeupsByThread,
    DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 5,
    MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
    SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
    fetchImpl: async () => ({ ok: true, json: async () => ({}) })
  })

  const executor = createTurnExecutor({
    threadsBaseDir,
    superAgent,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    headlessRunner: async () => ({ ok: true, output: '' }),
    bashRunner: async ({ command }) => {
      const m = command.match(/grp-(a1|a2|b1|b2)/)
      const key = m ? m[1] : 'unknown'
      return await new Promise((resolve) => resolvers.set(key, resolve))
    },
    diffStatReader: async () => '',
    workspaceBriefReader: () => '',
    effectiveMemfwRecaller: null,
    effectiveSkillHubRecaller: null,
    memfwVaultRoot: path.join(tmp, 'memfw'),
    experiencePath: path.join(tmp, 'exp.jsonl'),
    playbookPath: path.join(tmp, 'playbook.json'),
    resolvedHarnessProfilesDir: path.join(tmp, 'harness'),
    decisionRunner: async () => null,
    deepseekUrl: 'http://127.0.0.1:0/unused',
    resolvePolicyForWorktree: (pol) => pol || {},
    activeAborts,
    recordInfraCooldown: () => {},
    getActiveInfraCooldowns: () => ({}),
    isThreadAsyncEnabled: () => true,
    isThreadAlive: () => true,
    buildLiveJobsContextBlock: plane.buildLiveJobsContextBlock,
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev }),
    pendingDispatches,
    addActiveExtender: () => {},
    removeActiveExtender: () => {},
    emitDelta: () => {},
    persistAndNotify: () => {},
    notifyLive: () => {},
    schedulePersist: () => {},
    getEventScheduler: () => scheduler,
    spawnAsyncBackgroundJob: plane.spawnAsyncBackgroundJob,
    callSupervisorBrain: async () => JSON.stringify({ action: 'reply', content: '已派发两个独立 barrier 批次。' }),
    SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
    getMemProposalHandlers: () => ({ attachTurnMemoryProposals: async () => null }),
    searchMemfw: async () => [],
    getSnapshot: () => ({})
  })

  try {
    const assistantMsg = { id: 'm_a_p202', role: 'assistant', status: 'thinking', delegations: [], content: '', createdAt: Date.now() }
    thread.messages.push(assistantMsg)
    await executor.runTurnInBackground(thread, '运行两个独立 barrier 批次', assistantMsg, {
      worktreeInfo,
      brainId: 'deepseek-flash',
      targetHost: 'local',
      signal: new AbortController().signal,
      resumeState: {
        step: 1,
        maxSteps: 4,
        startedAt: Date.now(),
        loopMessages: [{ role: 'user', content: '运行两个独立 barrier 批次' }],
        approvedBashActions: [
          { action: 'dispatch_worker', role: 'research', mode: 'plan', effort: 'low', agent: 'glm-53', label: '组A-1', brief: 'grp-a1', _wakeupPolicy: 'barrier', _batchGroupId: 'bg_0' },
          { action: 'dispatch_worker', role: 'research', mode: 'plan', effort: 'low', agent: 'glm-53', label: '组A-2', brief: 'grp-a2', _wakeupPolicy: 'barrier', _batchGroupId: 'bg_0' },
          { action: 'dispatch_worker', role: 'research', mode: 'plan', effort: 'low', agent: 'glm-53', label: '组B-1', brief: 'grp-b1', _wakeupPolicy: 'barrier', _batchGroupId: 'bg_1' },
          { action: 'dispatch_worker', role: 'research', mode: 'plan', effort: 'low', agent: 'glm-53', label: '组B-2', brief: 'grp-b2', _wakeupPolicy: 'barrier', _batchGroupId: 'bg_1' }
        ]
      }
    })

    for (let i = 0; i < 60 && resolvers.size < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(plane.getThreadActiveBarriers(thread.id).length, 2, 'must register 2 separate barriers for bg_0 and bg_1')

    // Finish bg_0 while bg_1 is still running
    resolvers.get('a1')({ ok: true, exitCode: 0, output: 'a1 ok', elapsedMs: 500 })
    resolvers.get('a2')({ ok: true, exitCode: 0, output: 'a2 ok', elapsedMs: 600 })
    for (let i = 0; i < 60 && wakeupPrompts.length < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(wakeupPrompts.length, 1)
    assert.equal(plane.getThreadActiveBarriers(thread.id).length, 1)
    assert.match(wakeupPrompts[0], /组A-1/)
    assert.match(wakeupPrompts[0], /组A-2/)

    // Clean up bg_1
    resolvers.get('b1')({ ok: true, exitCode: 0, output: 'b1 ok', elapsedMs: 500 })
    resolvers.get('b2')({ ok: true, exitCode: 0, output: 'b2 ok', elapsedMs: 600 })
    for (let i = 0; i < 60 && wakeupPrompts.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(wakeupPrompts.length, 2)
    assert.equal(plane.getThreadActiveBarriers(thread.id).length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P2-03: buildBarrierConsolidatedWakeupPrompt never omits any worker even with 8 max-length failed workers', () => {
  const longDir = `/tmp/${'nested_segment_'.repeat(24)}`
  const eightHugeFailed = Array.from({ length: 8 }, (_, idx) => {
    const n = idx + 1
    return {
      jobId: `job_huge_${n}`,
      status: 'failed',
      title: `W${n}_TITLE_${'超长任务标题填充字符'.repeat(30)}`,
      agentLabel: `WorkerAgent-${n}-${'x'.repeat(40)}`,
      modelUsed: `ultra-model-v${n}-${'m'.repeat(40)}`,
      elapsedSec: 30 + n,
      outputFilePath: `${longDir}out_${n}.md`,
      digestPath: `${longDir}digest_${n}.md`,
      logPath: `${longDir}step_${n}.log`,
      error: `ERR_W${n}: ${'detailed_failure_stack_frame_'.repeat(22)}`,
      excerpt: `EXCERPT_W${n}: ${'verbose_log_output_line_'.repeat(45)}`
    }
  })

  // Sanity check inputs really exceed the extreme bounds specified in P2-03
  assert.ok(eightHugeFailed[0].title.length >= 300)
  assert.ok(eightHugeFailed[0].outputFilePath.length >= 370)
  assert.ok(eightHugeFailed[0].error.length >= 600)
  assert.ok(eightHugeFailed[0].excerpt.length >= 1000)

  const prompt = buildBarrierConsolidatedWakeupPrompt({
    entries: eightHugeFailed,
    threadId: 'th_p203_stress',
    barrierId: 'bar_p203stress'
  })

  assert.ok(
    prompt.length <= MAX_BARRIER_WAKEUP_PROMPT_CHARS,
    `expected prompt <= ${MAX_BARRIER_WAKEUP_PROMPT_CHARS} chars, got ${prompt.length}`
  )
  assert.match(prompt, /total=8 \(done=0, failed=8, cancelled=0\)/)
  for (let n = 1; n <= 8; n += 1) {
    assert.match(prompt, new RegExp(`- #${n} \\[failed\\] W${n}_TITLE_`), `worker #${n} title & status MUST be present`)
    assert.match(prompt, new RegExp(`ERR_W${n}:`), `worker #${n} error summary MUST be present`)
    assert.match(prompt, new RegExp(`out_${n}\\.md`), `worker #${n} output artifact basename MUST be present`)
  }

  // Also verify tight cap (400 chars) STILL includes all 8 worker markers & statuses without tail-dropping
  const tightPrompt = buildBarrierConsolidatedWakeupPrompt({
    entries: eightHugeFailed,
    threadId: 'th_tight',
    barrierId: 'bar_tight00001',
    maxChars: 400
  })
  assert.ok(tightPrompt.length <= 400, `expected tight prompt <= 400 chars, got ${tightPrompt.length}`)
  for (let n = 1; n <= 8; n += 1) {
    assert.match(tightPrompt, new RegExp(`- #${n} \\[failed\\]`), `worker #${n} floor line must survive even at maxChars=400`)
  }
})

test('P2-04(a): ALL workers failing pre-spawn returns dispatch_failed (zero false async_dispatched claim and zero spurious wakeup)', async () => {
  const tmp = makeTmpDir('cond-v124-p204a-')
  const h = makeAsyncPlaneHarness()
  const { plane, getThread, events, enqueueCalls, wakeupTurns } = h
  const th = getThread()
  const worktreeInfo = { id: 'wt-p204', path: tmp, displayName: 'DemoP204 · main', folderName: 'DemoP204', remoteRepoName: 'DemoP204' }

  const failingSpawn = () => {
    throw new Error('EACCES: unable to initialize worker sandbox')
  }
  failingSpawn.registerBatchBarrier = plane.registerBatchBarrier
  failingSpawn.failPreSpawnJobInBarrier = plane.failPreSpawnJobInBarrier
  failingSpawn.dropJobFromBarrier = plane.dropJobFromBarrier

  const dispatcher = createTurnStepDispatcher({
    threadsBaseDir: path.join(tmp, 'threads'),
    superAgent: {
      getSnapshot: () => ({
        roster: [{ id: 'glm-53', label: 'GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['research'] }],
        policy: { confirmBeforeDispatch: 'off', decisionHarness: { contextReadiness: 'off', guard: 'off' } }
      })
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    bashRunner: async () => ({ ok: true, exitCode: 0, output: '' }),
    memfwVaultRoot: path.join(tmp, 'memfw'),
    experiencePath: path.join(tmp, 'exp.jsonl'),
    playbookPath: path.join(tmp, 'playbook.json'),
    decisionRunner: async () => null,
    resolvePolicyForWorktree: (pol) => pol || {},
    recordInfraCooldown: () => {},
    getActiveInfraCooldowns: () => ({}),
    isThreadAsyncEnabled: () => true,
    isThreadAlive: () => true,
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev }),
    pendingDispatches: new Map(),
    addActiveExtender: () => {},
    removeActiveExtender: () => {},
    emitDelta: () => {},
    persistAndNotify: () => {},
    schedulePersist: () => {},
    getEventScheduler: () => makeFakeScheduler(),
    spawnAsyncBackgroundJob: failingSpawn
  })

  try {
    const loopMessages = [{ role: 'user', content: 'run 2 barrier workers' }]
    const assistantMsg = { id: 'm_a_p204a', role: 'assistant', status: 'thinking', delegations: [], content: '' }
    const turnState = { bashCalls: 0, workerCalls: 0, fleetCalls: 0, formatRetries: 0, lastRepeatFailSig: '', repeatFailCount: 0 }
    const res = await dispatcher.dispatchBashBatch({
      thread: th,
      userText: 'run 2 barrier workers',
      assistantMsg,
      worktreeInfo,
      brainId: th.brainId,
      targetHost: 'local',
      signal: new AbortController().signal,
      startedAt: Date.now(),
      ws: { scratchDir: tmp, memoryFile: path.join(tmp, 'mem.md'), rosterFile: path.join(tmp, 'roster.json') },
      saSnap: { roster: [], policy: {} },
      roster: [{ id: 'glm-53', label: 'GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['research'] }],
      systemPrompt: 'sys',
      recalledMemoryBlock: '',
      recalledMemoriesCount: 0,
      recalledMemFile: '',
      domainHarnessEffective: null,
      loopMessages,
      step: 1,
      maxSteps: 4,
      skipConfirmThisStep: true,
      bashActions: [
        { action: 'bash', command: 'sa-worker --agent glm-53 --role research "w1"', timeoutSec: 'auto', label: '失败切片1', wakeupPolicy: 'barrier', batchGroupId: 'bg_0' },
        { action: 'bash', command: 'sa-worker --agent glm-53 --role research "w2"', timeoutSec: 'auto', label: '失败切片2', wakeupPolicy: 'barrier', batchGroupId: 'bg_0' }
      ],
      turnState,
      prefixTracker: { compactLoopAndTrackPrefix: () => {}, getTurnStats: () => ({}) },
      updateMeter: () => '[METER step=2/4]'
    })

    await new Promise((r) => setTimeout(r, 40))

    assert.equal(res.outcome, 'dispatch_failed', 'must NOT return async_dispatched when 0 workers spawned')
    assert.equal(res.preSpawnFailures.length, 2)
    assert.equal(plane.getThreadActiveBarriers(th.id).length, 0, 'all-failed barrier must be released/cleaned up')
    assert.equal(enqueueCalls.length, 0, 'must NOT trigger spurious async wakeup when all workers failed pre-spawn')
    assert.equal(wakeupTurns.length, 0)
    assert.equal(assistantMsg.delegations.length, 2)
    assert.equal(assistantMsg.delegations[0].status, 'failed')
    assert.equal(assistantMsg.delegations[1].status, 'failed')

    const lastUserMsg = loopMessages.at(-1)
    assert.equal(lastUserMsg.role, 'user')
    assert.match(lastUserMsg.content, /\[DISPATCH_FAILED\]/)
    assert.match(lastUserMsg.content, /失败切片1/)
    assert.match(lastUserMsg.content, /失败切片2/)
    assert.match(lastUserMsg.content, /EACCES: unable to initialize worker sandbox/)
    assert.doesNotMatch(lastUserMsg.content, /now running asynchronously in the background/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P2-04(b): 1 worker failing pre-spawn + 1 worker spawning cleanly records pre-spawn failure as status="failed" (NOT cancelled) in consolidated wakeup', async () => {
  const h = makeAsyncPlaneHarness()
  const { plane, getThread, events, enqueueCalls, wakeupTurns } = h
  const th = getThread()
  const resolvers = new Map()

  const entries = [
    {
      act: { command: 'sa-worker --role research "first-fail"', wakeupPolicy: 'barrier', batchGroupId: 'bg_0' },
      meta: { isWorker: true, isFleet: false },
      pill: { key: 'fh_p204b_1', title: '预启动失败切片', agentId: 'codex', agentLabel: 'Codex', status: 'working' }
    },
    {
      act: { command: 'sa-worker --role research "second-ok"', wakeupPolicy: 'barrier', batchGroupId: 'bg_0' },
      meta: { isWorker: true, isFleet: false },
      pill: { key: 'fh_p204b_2', title: '正常执行切片', agentId: 'glm-53', agentLabel: 'GLM', status: 'working' }
    }
  ]

  let callNum = 0
  const partialFailSpawn = (entry, runOneEntryFn, opts) => {
    callNum += 1
    if (callNum === 1) {
      throw new Error('worktree lock conflict during pre-spawn')
    }
    return plane.spawnAsyncBackgroundJob(entry, runOneEntryFn, opts)
  }
  partialFailSpawn.registerBatchBarrier = plane.registerBatchBarrier
  partialFailSpawn.failPreSpawnJobInBarrier = plane.failPreSpawnJobInBarrier
  partialFailSpawn.dropJobFromBarrier = plane.dropJobFromBarrier

  const runOneEntry = async (entry) => {
    const res = await new Promise((resolve) => resolvers.set(entry.pill.key, resolve))
    entry.pill.status = res.ok ? 'done' : 'failed'
    entry.pill.output = res.output || ''
    entry.pill.elapsedMs = 1200
    return { act: entry.act, pill: entry.pill, res }
  }

  const spawnRes = spawnAsyncBatchWithOptionalBarrier({
    asyncEntries: entries,
    isParallelBatch: true,
    runOneEntry,
    spawnAsyncBackgroundJob: partialFailSpawn,
    thread: th,
    assistantMsg: { id: 'm_p204b' },
    worktreeInfo: { path: th.worktreePath, displayName: th.worktreeName },
    brainId: th.brainId,
    targetHost: 'local',
    ws: { scratchDir: '/tmp' },
    recordThreadEvent: (tid, ev) => events.push({ threadId: tid, ...ev })
  })

  assert.equal(spawnRes.spawnedJobs.length, 1)
  assert.equal(spawnRes.preSpawnFailures.length, 1)
  assert.equal(spawnRes.allPreSpawnFailed, false)
  assert.equal(spawnRes.preSpawnFailures[0].title, '预启动失败切片')
  assert.match(spawnRes.preSpawnFailures[0].error, /worktree lock conflict during pre-spawn/)
  assert.equal(entries[0].pill.status, 'failed')
  assert.equal(enqueueCalls.length, 0, 'must wait for live sibling before waking Brain')

  // Live sibling finishes -> single consolidated wakeup includes pre-spawn failure as [failed] + live sibling as [done]!
  resolvers.get('fh_p204b_2')({ ok: true, exitCode: 0, output: 'live sibling completed cleanly' })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(enqueueCalls.length, 1)
  assert.equal(wakeupTurns.length, 1)
  assert.equal(plane.getThreadActiveBarriers(th.id).length, 0)

  const prompt = wakeupTurns[0].wakeupPrompt
  assert.match(prompt, /total=2 \(done=1, failed=1, cancelled=0\)/)
  assert.match(prompt, /- #1 \[failed\] 预启动失败切片/)
  assert.match(prompt, /worktree lock conflict during pre-spawn/)
  assert.match(prompt, /- #2 \[done\] 正常执行切片/)
  assert.doesNotMatch(prompt, /\[cancelled\]/)

  const factEntries = wakeupTurns[0].wakeupMsg._wakeupFact.entries
  assert.deepEqual(
    factEntries.map((e) => [e.title, e.status]),
    [
      ['预启动失败切片', 'failed'],
      ['正常执行切片', 'done']
    ]
  )
})
