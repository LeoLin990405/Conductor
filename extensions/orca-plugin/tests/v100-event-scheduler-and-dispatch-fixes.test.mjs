import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createEventDrivenScheduler,
  detectEmptyWorkerExit,
  evaluateJobLiveness,
  extractStreamKey,
  recoverOrphanedJobsFromEvents
} from '../worker/orchestrator/event-scheduler.mjs'
import {
  applyApprovedDispatchOverrides,
  evaluateBatchDispatchActions
} from '../worker/orchestrator/chat-routing-helpers.mjs'
import {
  appendThreadEvent,
  serializeJobSummary
} from '../worker/orchestrator/chat-store.mjs'
import {
  extractTaskFeatures,
  recommendForRole,
  runDecisionModel
} from '../worker/decision/index.mjs'
import { resolveEffectiveModelLabel } from '../worker/runtime/index.mjs'

test('v10.0 Event-Driven Scheduler: supersede zombies, liveness auto-extend & 90s stall Policy A, empty-exit detection, thread cancel & restart orphan recovery', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v100-evsched-'))
  try {
    // 1. Stream key normalization matches retries to original stream
    assert.equal(
      extractStreamKey({ outputFilePath: '/tmp/scratch/memfw-s2b.md' }),
      extractStreamKey({ outputFilePath: '/tmp/scratch/memfw-s2.md' })
    )
    assert.equal(
      extractStreamKey({ title: '产线2四派-架构模块体检' }),
      extractStreamKey({ title: '产线2-架构模块体检' })
    )

    // 2. Empty-exit detection catches Grok-style 134B stub while passing real reports
    const stubFile = path.join(tmpDir, 'memfw-s4.md')
    fs.writeFileSync(stubFile, '这是只读盘点。我先并行核对 memfw 的只读子命令和本机运行态。', 'utf8')
    const emptyRes = detectEmptyWorkerExit({ outputFilePath: stubFile, output: '这是只读盘点。我先并行核对', exitCode: 0, elapsedMs: 48_000 })
    assert.equal(emptyRes.isEmpty, true)

    const realFile = path.join(tmpDir, 'memfw-s1.md')
    fs.writeFileSync(realFile, '# MemFW Report\n\n| Key | Value |\n|---|---|\n| HEAD | 930dae83 |\n', 'utf8')
    const realRes = detectEmptyWorkerExit({ outputFilePath: realFile, output: 'done', exitCode: 0, elapsedMs: 60_000 })
    assert.equal(realRes.isEmpty, false)

    // 3. Scheduler: registerJob auto-supersedes matching older zombie; liveness auto-extends while alive & emits job.stalled under Policy A
    const activeJobs = new Map()
    const recordedEvents = []
    const stallWakeups = []
    const recordThreadEvent = (tid, ev) => {
      recordedEvents.push({ tid, ...ev })
      appendThreadEvent(tid, ev, tmpDir)
    }

    const sched = createEventDrivenScheduler({
      activeJobs,
      threadsBaseDir: tmpDir,
      recordThreadEvent,
      persistAndNotify: () => {},
      onStallWakeup: (ev) => stallWakeups.push(ev),
      stallThresholdMs: 90_000,
      pollIntervalMs: 0,
      maxAutoRetries: 2,
      scratchProbeFn: () => ({ totalBytes: 100, maxMtimeMs: 1000 })
    })

    try {
      let abortedOld = false
      const oldJob = {
        id: 'job_old_s2',
        threadId: 'th_1',
        turnId: 'm_1',
        pillKey: 'fh_1_2',
        status: 'running',
        startedAt: 1000,
        abortController: { abort: () => { abortedOld = true } },
        pill: { title: '产线2-架构模块体检', agentId: 'antigravity', vendor: 'google', outputFilePath: path.join(tmpDir, 'memfw-s2.md'), procCount: 1, cpuSec: 0, output: '' },
        act: { command: 'sa-worker ...' },
        ws: { scratchDir: tmpDir }
      }
      activeJobs.set(oldJob.id, oldJob)
      sched.registerJob(oldJob)

      // Dispatch replacement for same stream -> must automatically supersede & abort oldJob!
      let extendedBy = 0
      const newJob = {
        id: 'job_new_s2',
        threadId: 'th_1',
        turnId: 'm_2',
        pillKey: 'fh_2_1',
        status: 'running',
        startedAt: 2000,
        abortController: { abort: () => {} },
        extender: { extend: (s) => { extendedBy += s; return { ok: true, addedSec: s, maxSec: 2700 } } },
        pill: { title: '产线2四派-架构模块体检', agentId: 'claude', vendor: 'anthropic', outputFilePath: path.join(tmpDir, 'memfw-s2b.md'), procCount: 4, cpuSec: 2.5, maxSec: 1800, output: '' },
        act: { command: 'sa-worker ...' },
        ws: { scratchDir: tmpDir }
      }
      activeJobs.set(newJob.id, newJob)
      const reg = sched.registerJob(newJob)
      assert.deepEqual(reg.supersededIds, ['job_old_s2'])
      assert.equal(abortedOld, true)
      assert.equal(activeJobs.has('job_old_s2'), false)
      assert.ok(recordedEvents.some((e) => e.type === 'job.superseded' && e.payload.jobId === 'job_old_s2'))

      // While alive (procCount=4 subagents) near maxSec -> auto-extends silently (no manual +15m needed!)
      const tickAlive = sched.tickLiveness(2000 + 1400 * 1000)
      assert.equal(tickAlive.length, 0)
      assert.equal(extendedBy, 900)
      assert.match(newJob.pill.livenessLabel, /4 子进程/)

      // Drop subagents to 1 & zero delta for 95s -> emits job.stalled + Policy A auto-retry!
      newJob.pill.procCount = 1
      sched.tickLiveness(2000 + 1400 * 1000 + 10_000) // lastAliveAt was 1402000, now 10s silent
      const tickStall = sched.tickLiveness(2000 + 1400 * 1000 + 95_000)
      assert.equal(tickStall.length, 1)
      assert.equal(tickStall[0].kind, 'job.stalled')
      assert.equal(tickStall[0].autoRetry, true)
      assert.equal(tickStall[0].retryCount, 1)
      assert.equal(stallWakeups.length, 1)
      assert.equal(activeJobs.has('job_new_s2'), false)

      // Thread cancel stops all active jobs for that thread
      let cancelledChild = false
      const liveJob = {
        id: 'job_live_cancel',
        threadId: 'th_1',
        turnId: 'm_3',
        pillKey: 'fh_3_1',
        status: 'running',
        startedAt: Date.now(),
        abortController: { abort: () => { cancelledChild = true } },
        pill: { title: '产线3', agentId: 'codex', vendor: 'openai' },
        act: { command: 'sa-worker ...' },
        ws: { scratchDir: tmpDir }
      }
      activeJobs.set(liveJob.id, liveJob)
      sched.registerJob(liveJob)
      const cancelled = sched.handleThreadCancelled('th_1')
      assert.deepEqual(cancelled, ['job_live_cancel'])
      assert.equal(cancelledChild, true)
      assert.equal(activeJobs.size, 0)
    } finally {
      sched.stop()
    }

    // 4. Restart orphan recovery detects unclosed `step.dispatched` from events.jsonl
    appendThreadEvent('th_restart', {
      turnId: 'm_r1',
      type: 'step.dispatched',
      payload: { role: 'worker', jobId: 'job_orphan_1', pillKey: 'fh_1_1', title: '未收口任务', agentId: 'claude' }
    }, tmpDir)
    const orphans = recoverOrphanedJobsFromEvents([{ id: 'th_restart', worktreePath: tmpDir, worktreeName: 'Repo' }], {
      threadsBaseDir: tmpDir,
      recordThreadEvent
    })
    assert.equal(orphans.th_restart?.length, 1)
    assert.equal(orphans.th_restart[0].jobId, 'job_orphan_1')
    assert.ok(fs.existsSync(path.join(tmpDir, 'th_restart', 'scheduler-cursor.json')))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v10.0 Dispatch & Display Fixes: failover model leak cleared, cross-vendor override drops old model, and /swarm fans out across 5 distinct vendors sequentially', async () => {
  // 1. serializeJobSummary NEVER leaks pre-failover `stepfun/step-5` onto backup `antigravity`
  const summary = serializeJobSummary({
    id: 'job_fo',
    threadId: 'th_1',
    turnId: 'm_1',
    pillKey: 'fh_1_2',
    status: 'running',
    startedAt: Date.now() - 5000,
    act: { _resolvedAgent: 'step-5', _resolvedModel: 'stepfun/step-5' },
    pill: {
      title: '产线2',
      agentId: 'antigravity',
      agentLabel: 'Antigravity',
      vendor: 'google',
      modelUsed: null,
      failoverNote: 'step-5 failed -> Antigravity'
    }
  })
  assert.equal(summary.agentId, 'antigravity')
  assert.equal(summary.modelUsed, null, 'must NOT leak stepfun/step-5 after failover to antigravity')

  // 2. applyApprovedDispatchOverrides clears stale model when switching agentId across vendors
  const { approvedBashActions } = applyApprovedDispatchOverrides({
    bashActions: [{ command: 'sa-worker --agent auto --role architect --mode plan "audit"', label: '产线2' }],
    approvalItems: [{ index: 0, isWorker: true, role: 'architect', agentId: 'step-5', model: 'stepfun/step-5', mode: 'plan', effort: 'high', context: 'large' }],
    items: [{ index: 0, agentId: 'claude', mode: 'plan', effort: 'high', context: 'large' }] // no model passed!
  })
  assert.match(approvedBashActions[0].command, /--agent claude/)
  assert.doesNotMatch(approvedBashActions[0].command, /stepfun\/step-5/, 'must drop stale model from previous vendor')

  // 3. evaluateBatchDispatchActions spreads 5 parallel `/swarm` workers across 5 DISTINCT vendors sequentially!
  const roster = [
    { id: 'step-5', label: 'Step-5', vendor: 'stepfun', available: true, remainingPct: 100, roles: ['research', 'architect', 'implement'] },
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, remainingPct: 80, roles: ['architect', 'implement', 'review', 'research'] },
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, remainingPct: 65, roles: ['implement', 'review', 'debug', 'research'] },
    { id: 'glm-53', label: 'GLM-5.3', vendor: 'zhipu', available: true, remainingPct: 95, roles: ['research', 'implement', 'review'] },
    { id: 'grok', label: 'Grok', vendor: 'xai', available: true, remainingPct: 98, roles: ['research', 'implement'] },
    { id: 'minimax-m3', label: 'MiniMax', vendor: 'minimax', available: true, remainingPct: 100, roles: ['research', 'implement'] }
  ]
  const bashActions = [0, 1, 2, 3, 4].map((i) => ({
    label: `产线${i + 1}`,
    command: `sa-worker --agent auto --role architect --mode plan --effort high "stream ${i + 1}"`
  }))
  const parsedSpecs = bashActions.map((_, i) => ({
    agent: 'auto',
    role: 'architect',
    mode: 'plan',
    effort: 'high',
    briefPreview: `stream ${i + 1}`
  }))

  let concurrentInFlight = 0
  let maxConcurrent = 0
  const evals = await evaluateBatchDispatchActions({
    bashActions,
    parsedSpecs,
    userText: '/swarm 5 parallel audit streams',
    repoKey: 'memfw',
    roster,
    livePolicy: { decisionBackend: 'local-bandit' },
    expEntries: [],
    decisionRunner: async (opts) => {
      concurrentInFlight += 1
      maxConcurrent = Math.max(maxConcurrent, concurrentInFlight)
      await new Promise((r) => setTimeout(r, 5))
      const res = await runDecisionModel(opts)
      concurrentInFlight -= 1
      return res
    },
    extractTaskFeaturesFn: extractTaskFeatures,
    recommendForRoleFn: recommendForRole,
    resolveEffectiveModelLabelFn: resolveEffectiveModelLabel
  })

  assert.equal(maxConcurrent, 1, 'batch decision evaluation must run sequentially to avoid local-8B stampedes')
  const chosenVendors = evals.map((e) => e.unified.agent.vendor)
  assert.equal(new Set(chosenVendors).size, 5, `expected 5 distinct vendors for 5 parallel streams, got: ${chosenVendors.join(', ')}`)
  assert.ok(evals.some((e) => e.unified.agent.id === 'claude'), 'healthy flagship Claude should participate in high-complexity swarm')
})
