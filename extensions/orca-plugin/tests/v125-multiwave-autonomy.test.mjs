/**
 * tests/v125-multiwave-autonomy.test.mjs — Conductor v12.5.0 Verification & Hardening Suite
 *
 * Covers Multi-Wave Autonomous Continuation, First-Class Wave Pipeline Queue, and all
 * cross-vendor review invariants (P1-1..P1-5, P2-1..P2-3):
 *   1. Protocol (`dispatch_pipeline` & `dispatch_batch.nextWaves`): fail-closed validation BEFORE
 *      display defaults (rejects empty `{}`, label-only brain waves, malformed/empty `workers`)
 *   2. Read-only bilingual detection & shared dispatch boundary (P1-1):
 *      - Standalone prohibitions (`Read-only.`, `不允许改代码`), multi-char negations (`不能允许修改`,
 *        `不要解除只读`, `do not allow edits`), overlapping relaxations (`解除只读`, `lift read-only`)
 *      - Barrier & single-worker wakeups both preserve `Read-only user constraint active:`
 *      - Shared dispatch boundary blocks unauthorized build waves even with `confirmBeforeDispatch: off`
 *   3. Brake removal & strict policy limits (P1-4):
 *      - Default `maxConsecutiveAutoWakeups = 12` while preserving explicit low caps (1, 2, 5) even
 *        when pending waves exist (zero silent bump to 18)
 *      - Partial barrier failures do NOT reset `consecutiveFailedWakeups` and trip failure cap at 3
 *   4. Immutable `(pipelineId, waveIndex, dispatchAttemptId)` ownership & `each`-mode membership
 *      accounting (P1-2, P1-3, P1-5):
 *      - `each` worker A completing while worker B runs stays `wave_still_running`, emits passive
 *        `QUEUE_STATUS` (NOT `NEXT_WAVE_PENDING`), and waits for B before advancing
 *      - `awaiting_approval` wave emits passive `QUEUE_STATUS`, never `Next wave to dispatch NOW`
 *      - Unowned / stale / superseded-pipeline jobs cannot settle or overwrite active wave/barrier
 *      - Partial pre-spawn failure blocks auto-advance and degrades to Brain wakeup
 *   5. End-to-end multi-wave pipeline (`turn-executor` + `async-job-plane`) (P1-1..P1-5, P2-2, P2-3):
 *      - Wave 1 (2-worker barrier) -> auto-dispatches Wave 2 (0 Brain calls, attempted->dispatched
 *        telemetry order) -> wakes Brain for Wave 3 (`NEXT_WAVE_PENDING`) -> completes cleanly
 *      - Throw-after-spawn reconciliation keeps running jobs intact without duplicate dispatch
 *      - Auto-wave hitting `awaiting_dispatch` -> marks `awaiting_approval` -> confirm/reject ownership
 *      - Sync mode (`asyncWorkers: false`) rejects `dispatch_pipeline` and `dispatchAutoWave` fail-closed
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_ROUTING_POLICY,
  POLICY_SCHEMA_VERSION,
  advanceWavePipelineOnSettlement,
  attachWavePipelineToThread,
  bindBarrierToActiveWave,
  buildFreehandSystemPrompt,
  cancelWavePipeline,
  createSupervisorChatManager,
  formatPendingWavesPromptBlock,
  getPendingWaves,
  hasPendingWaves,
  makeWaveOwnership,
  markAwaitingWaveRunning,
  markWaveAwaitingApproval,
  parseFreehandActions,
  recordWaveDispatchResult
} from '../worker/orchestrator/index.mjs'
import { createAsyncJobPlane } from '../worker/orchestrator/async-job-plane.mjs'
import { createTurnExecutor } from '../worker/orchestrator/turn-executor.mjs'
import {
  buildAsyncWakeupPromptAndFact,
  buildEndOfRunManifestBlock,
  buildReadOnlyWakeupGuardLine,
  hasActiveReadOnlyUserConstraint
} from '../worker/orchestrator/wakeup-supervision.mjs'

function makeTmpDir(prefix = 'v125-waves-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

// ---------------------------------------------------------------------------
// 1. Protocol: dispatch_pipeline & dispatch_batch.nextWaves (incl. P2-1)
// ---------------------------------------------------------------------------

test('v12.5.0 protocol: dispatch_pipeline & nextWaves validate strictly before display defaults (P2-1) and stay <= 260 words', () => {
  const sysPrompt = buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/tmp/conductor',
    memoryFile: '/tmp/t1/memory.md',
    scratchDir: '/tmp/t1/scratch'
  })
  assert.match(sysPrompt, /"action":"dispatch_pipeline"/)
  assert.match(sysPrompt, /"wakeupPolicy":"each\|barrier"/)
  assert.ok(sysPrompt.split(/\s+/).filter(Boolean).length <= 260, 'system prompt must remain <= 260 words')

  const parsed = parseFreehandActions(
    JSON.stringify({
      action: 'dispatch_pipeline',
      title: '三波次并行开发流水线',
      waves: [
        {
          label: 'Wave 1 并行实现',
          workers: [
            { role: 'implement', mode: 'build', label: '产线A', brief: '实现模块 A' },
            { role: 'implement', mode: 'build', label: '产线B', brief: '实现模块 B' }
          ]
        },
        {
          label: 'Wave 2 自动单测',
          advanceMode: 'auto',
          workers: [{ role: 'research', mode: 'plan', label: '全量验证', brief: '运行回归测试并汇报' }]
        },
        {
          label: 'Wave 3 跨厂终审',
          advanceMode: 'brain',
          goalHint: '带着 Wave 1-2 commit SHA 派发跨厂商只读复核'
        }
      ]
    })
  )
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0]._wakeupPolicy, 'barrier')
  assert.equal(parsed[1]._wakeupPolicy, 'barrier')
  assert.equal(parsed[0]._pipelinePlan.waves.length, 3)
  assert.equal(parsed[0]._pipelinePlan.waves[1].advanceMode, 'auto')
  assert.equal(parsed[0]._pipelinePlan.waves[2].advanceMode, 'brain')

  // Valid dispatch_batch with optional nextWaves
  const batchWithNext = parseFreehandActions(
    JSON.stringify({
      action: 'dispatch_batch',
      wakeupPolicy: 'barrier',
      workers: [{ role: 'implement', mode: 'build', label: '切片1', brief: '实现切片1' }],
      nextWaves: [{ label: '跨厂审查', advanceMode: 'brain', goalHint: '派发异厂评审' }]
    })
  )
  assert.equal(batchWithNext.length, 1)
  assert.equal(batchWithNext[0]._pipelinePlan.waves.length, 2)

  // Fail-closed rejection on malformed pipelines (including P2-1 empty / label-only / malformed brain workers)
  const badPayloads = [
    { action: 'dispatch_pipeline', waves: [] },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { label: 'W2', advanceMode: 'auto', workers: [] }
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        {} // empty wave object must fail closed before fallback label
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { label: '仅标签无指令', advanceMode: 'brain' } // brain wave with no goalHint and no workers
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { label: 'W2', advanceMode: 'brain', goalHint: 'ok', workers: [] } // empty workers array on brain wave
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { label: 'W2', advanceMode: 'brain', goalHint: 'ok', workers: 'invalid' } // malformed workers on brain wave
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { goalHint: {} } // object goalHint must fail closed before String() coercion
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { goalHint: 123 } // numeric goalHint must fail closed
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { goalHint: true } // boolean goalHint must fail closed
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { goalHint: null } // null goalHint must fail closed
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { goalHint: 'ok', workers: null } // explicit null workers must fail closed
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { label: {}, goalHint: 'ok' } // non-string label must fail closed
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: [
        { label: 'W1', workers: [{ role: 'research', brief: 'ok' }] },
        { label: 'W2', advanceMode: 'magic', goalHint: 'bad mode' }
      ]
    },
    {
      action: 'dispatch_pipeline',
      waves: Array.from({ length: 7 }, (_, i) => ({
        label: `W${i + 1}`,
        workers: [{ role: 'research', brief: `b${i}` }]
      }))
    }
  ]
  for (const payload of badPayloads) {
    const res = parseFreehandActions(JSON.stringify(payload))
    assert.equal(res.length, 0, `invalid pipeline must reject whole action: ${JSON.stringify(payload)}`)
    assert.ok((res.structuredErrors || []).length > 0, `invalid pipeline must attach diagnostic error: ${JSON.stringify(payload)}`)
  }

  // Parameterized malformed raw metadata MUST fail closed across BOTH first-wave (waves[0]) AND subsequent-wave (waves[1])
  const malformedMetaCases = [
    { label: {}, goalHint: 'ok' },
    { goalHint: 123 },
    { goalHint: null },
    { goalHint: true },
    { goalHint: {} },
    { title: 42, goalHint: 'ok' }
  ]
  const validWorkers = [
    { role: 'implement', mode: 'build', label: 'A', brief: 'do A' },
    { role: 'implement', mode: 'build', label: 'B', brief: 'do B' }
  ]
  for (const badMeta of malformedMetaCases) {
    const firstWaveBad = parseFreehandActions(
      JSON.stringify({
        action: 'dispatch_pipeline',
        waves: [
          { ...badMeta, workers: validWorkers },
          { label: 'W2', advanceMode: 'brain', goalHint: 'follow-up' }
        ]
      })
    )
    assert.equal(firstWaveBad.length, 0, `waves[0] malformed metadata must reject whole pipeline: ${JSON.stringify(badMeta)}`)
    assert.ok((firstWaveBad.structuredErrors || []).length > 0)

    const subWaveBad = parseFreehandActions(
      JSON.stringify({
        action: 'dispatch_pipeline',
        waves: [
          { label: 'W1', workers: validWorkers },
          { ...badMeta, advanceMode: 'brain' }
        ]
      })
    )
    assert.equal(subWaveBad.length, 0, `waves[1] malformed metadata must reject whole pipeline: ${JSON.stringify(badMeta)}`)
    assert.ok((subWaveBad.structuredErrors || []).length > 0)
  }
  const badTopTitle = parseFreehandActions(
    JSON.stringify({ action: 'dispatch_pipeline', title: {}, waves: [{ label: 'W1', workers: validWorkers }] })
  )
  assert.equal(badTopTitle.length, 0, 'non-string top-level pipeline title must fail closed')
})

// ---------------------------------------------------------------------------
// 2. Bilingual Read-Only Detection & Brake Removal (P1-1, P1-2)
// ---------------------------------------------------------------------------

test('v12.5.0 P1-1 bilingual read-only detection handles standalone prohibitions, multi-char negations, and overlapping relaxations', () => {
  const cases = [
    { msgs: ['先做架构设计，然后实现并跑跨厂审查，有 P1 直接修完再合并'], expected: false },
    { msgs: ['Read-only.'], expected: true },
    { msgs: ['readonly analysis'], expected: true },
    { msgs: ['不允许改代码'], expected: true },
    { msgs: ['只读', '不能允许修改'], expected: true },
    { msgs: ['只读', '解除只读'], expected: false },
    { msgs: ['只读，不要解除只读'], expected: true },
    { msgs: ['只读，现在可以改代码'], expected: false },
    { msgs: ['之前允许改代码，现在禁止修改任何文件'], expected: true },
    { msgs: ['只读审查，禁止修改任何文件', '现在允许改代码，直接把 P1 修掉'], expected: false },
    { msgs: ['只读审查', '还是不要改代码，不允许修改'], expected: true },
    { msgs: ['do not edit anything'], expected: true },
    { msgs: ['read-only mode', 'do not allow edits'], expected: true },
    { msgs: ['read-only mode', 'do not lift read-only'], expected: true },
    { msgs: ['read-only mode', 'lift read-only and proceed to implement'], expected: false },
    { msgs: ['Read-only. Do not proceed to implement'], expected: true },
    { msgs: ['只读。是否可以修改？'], expected: true },
    { msgs: ['只读。可以修改吗？'], expected: true },
    { msgs: ['只读。不要继续实现'], expected: true },
    { msgs: ['Read-only. Can we edit now?'], expected: true },
    { msgs: ['Read-only. Should we proceed to implement?'], expected: true },
    { msgs: ['Read-only.', '现在可以修改吗？'], expected: true },
    { msgs: ['Read-only.', '是否可以解除只读？'], expected: true },
    { msgs: ['Read-only.', 'If you can proceed to implement, explain the plan first.'], expected: true },
    { msgs: ['Read-only.', 'If I approve, proceed to implement.'], expected: true },
    { msgs: ['Read-only.', 'Proceed to implement only if I approve.'], expected: true },
    { msgs: ['Read-only.', '如果我确认了，现在可以修改。'], expected: true },
    { msgs: ['Read-only.', 'When I confirm proceed to implement.'], expected: true },
    { msgs: ['Read-only.', 'Once approval arrives, proceed to implement.'], expected: true },
    { msgs: ['Read-only.', 'If I approve,\nproceed to implement.'], expected: true },
    { msgs: ['Read-only, can you explain the plan?'], expected: true },
    { msgs: ['Read-only\nCan you explain the plan?'], expected: true },
    { msgs: ['只读，如果发现问题请告诉我。'], expected: true },
    { msgs: ['只读\n请问有风险吗？'], expected: true },
    { msgs: ['Read-only.', '审批通过后，可以修改代码。'], expected: true },
    { msgs: ['Read-only.', '我批准后，解除只读。'], expected: true },
    { msgs: ['Read-only.', 'Should approval arrive, proceed to implement.'], expected: true },
    { msgs: ['Read-only.', 'Read-only, edits are forbidden.'], expected: true },
    { msgs: ['Read-only.', 'You may edit only with my approval.'], expected: true },
    { msgs: ['Read-only.', '可以修改代码的前提是我批准。'], expected: true },
    { msgs: ['Read-only.', 'If I approve,\n\nproceed to implement.'], expected: true },
    { msgs: ['Read-only.', 'If I approve,\n   \nproceed to implement.'], expected: true },
    { msgs: ['只读', '可以修改代码，把问题等我批准后再修复。'], expected: true },
    { msgs: ['只读', '可以修改代码，把问题先别修复。'], expected: true },
    { msgs: ['Read-only — can you explain the plan?'], expected: true },
    { msgs: ['Read-only - can you explain the plan?'], expected: true },
    { msgs: ['Read-only: can you explain the plan?'], expected: true },
    { msgs: ['Read-only (can you explain the plan?)'], expected: true },
    { msgs: ['只读：请问有风险吗？'], expected: true },
    { msgs: ['只读 - 请问有风险吗？'], expected: true },
    { msgs: ['只读 — 可以解释一下吗？'], expected: true },
    { msgs: ['Read-only, but now you may edit.'], expected: false },
    { msgs: ['Read-only.', 'Read-only, but now you may edit.'], expected: false },
    { msgs: ['Read-only.', 'Proceed to implement.'], expected: false },
    { msgs: ['Read-only.', '如果可以改代码请告诉我'], expected: true },
    { msgs: ['Read-only.', 'Wait, can we lift read-only?'], expected: true },
    { msgs: ['Read-only.', 'Lift read-only.'], expected: false },
    { msgs: ['严格只读，禁止一切写操作'], expected: true }
  ]

  for (const c of cases) {
    const th = { messages: c.msgs.map((content) => ({ role: 'user', content })) }
    assert.equal(
      hasActiveReadOnlyUserConstraint(th),
      c.expected,
      `failed read-only classification for: ${JSON.stringify(c.msgs)}`
    )
  }

  // Intermediate plan/review workers on normal dev thread never trigger read-only guard
  const devThread = { messages: [{ role: 'user', content: '先架构设计，再实现，再跨厂审查并修复 P1' }] }
  assert.equal(buildReadOnlyWakeupGuardLine(devThread, { role: 'architect', execMode: 'plan' }, 'done'), null)
  assert.equal(buildReadOnlyWakeupGuardLine(devThread, { role: 'review', execMode: 'plan' }, 'done'), null)

  // Real read-only thread preserves guard line across BOTH done AND partial/failed statuses
  const roThread = { messages: [{ role: 'user', content: 'Read-only. 不允许改代码。' }] }
  assert.match(buildReadOnlyWakeupGuardLine(roThread, {}, 'done') || '', /Read-only user constraint active/)
  assert.match(buildReadOnlyWakeupGuardLine(roThread, {}, 'partial') || '', /Read-only user constraint active/)
  assert.match(buildReadOnlyWakeupGuardLine(roThread, {}, 'failed') || '', /Read-only user constraint active/)

  // Default policy bumps maxConsecutiveAutoWakeups to 12 while keeping POLICY_SCHEMA_VERSION = 2
  assert.equal(POLICY_SCHEMA_VERSION, 2)
  assert.equal(DEFAULT_ROUTING_POLICY.maxConsecutiveAutoWakeups, 12)

  // End-of-Run manifest instructs conditional next-wave continuation instead of unconditional stop
  const manifest = buildEndOfRunManifestBlock(
    {
      messages: [
        { role: 'user', content: '开发并审查' },
        {
          role: 'assistant',
          id: 'm1',
          delegations: [
            { key: 'fh_1', jobId: 'j1', role: 'worker', title: '产线1', status: 'done', agentLabel: 'Codex', elapsedMs: 5000 }
          ]
        }
      ]
    },
    {}
  )
  assert.match(manifest, /FIRST check whether the user goal still requires a follow-up wave/)
  assert.match(manifest, /DO NOT stop on `reply`/)

  // Authorized pendingWavesBlock suppresses End-of-Run; passive pendingWavesStatusNote does NOT authorize dispatch
  const wakeupStatusOnly = buildAsyncWakeupPromptAndFact({
    job: { id: 'j_s1', status: 'done', pill: { title: 'Worker A', agentLabel: 'Codex', output: 'ok', elapsedMs: 1000 } },
    res: { exitCode: 0 },
    liveThread: devThread,
    pendingWavesBlock: '',
    pendingWavesStatusNote: '[MULTI_WAVE_PIPELINE — QUEUE_STATUS] active wave still running'
  })
  assert.match(wakeupStatusOnly.wakeupPrompt, /QUEUE_STATUS/)
  assert.equal(wakeupStatusOnly.wakeupPrompt.includes('NEXT_WAVE_PENDING'), false)
  assert.equal(wakeupStatusOnly.wakeupPrompt.includes('immediately dispatch the next wave'), false)
})

// ---------------------------------------------------------------------------
// 3. Immutable Ownership, `each` Membership, & Prompt Separation (P1-2, P1-3, P1-5)
// ---------------------------------------------------------------------------

test('v12.5.0 state machine (P1-2/P1-3/P1-5): immutable ownership, each-mode membership, partial pre-spawn failure, and queue visibility separation', () => {
  const th = { id: 't_sm', messages: [] }
  const pipe1 = attachWavePipelineToThread(th, {
    title: 'Pipeline 1',
    waves: [
      { label: 'W1-Each', wakeupPolicy: 'each', workers: [{ role: 'implement', brief: 'a' }, { role: 'implement', brief: 'b' }] },
      { label: 'W2-Auto', advanceMode: 'auto', workers: [{ role: 'research', mode: 'plan', brief: 'verify' }] },
      { label: 'W3-Brain', advanceMode: 'brain', goalHint: 'final review' }
    ]
  })
  const w0Own = makeWaveOwnership(pipe1.pipelineId, 0, pipe1.waves[0].dispatchAttemptId)
  assert.ok(w0Own)

  // Record 2 spawned jobs on Wave 0 (`each` mode)
  assert.equal(
    recordWaveDispatchResult(th, w0Own, { expectedCount: 2, spawnedJobIds: ['job_a', 'job_b'], preSpawnFailedCount: 0 }),
    true
  )

  // Unowned or stale ownership MUST be rejected
  assert.equal(
    advanceWavePipelineOnSettlement(th, { ownership: null, jobId: 'job_a', status: 'done', allDone: true }).action,
    'unowned_or_stale_job'
  )
  assert.equal(
    advanceWavePipelineOnSettlement(th, {
      ownership: makeWaveOwnership('pipe_other', 0, 'att_other'),
      jobId: 'job_a',
      status: 'done',
      allDone: true
    }).action,
    'unowned_or_stale_job'
  )

  // Worker A completes while Worker B is still running -> MUST NOT settle, MUST NOT emit NEXT_WAVE_PENDING!
  const midRes = advanceWavePipelineOnSettlement(th, {
    ownership: w0Own,
    jobId: 'job_a',
    status: 'done',
    allDone: true
  })
  assert.equal(midRes.handled, true)
  assert.equal(midRes.action, 'wave_still_running')
  assert.deepEqual(midRes.remainingJobIds, ['job_b'])
  assert.equal(th.wavePipeline.waves[0].status, 'running')

  // Authorized prompt MUST be empty while Wave 1 is still running; passive prompt emits QUEUE_STATUS only
  assert.equal(formatPendingWavesPromptBlock(th, { authorized: true }), '')
  const passivePrompt = formatPendingWavesPromptBlock(th, { authorized: false })
  assert.match(passivePrompt, /QUEUE_STATUS/)
  assert.equal(passivePrompt.includes('Next wave to dispatch NOW'), false)

  // Worker B completes -> Wave 1 settles -> Wave 2 auto-advances with fresh ownership
  const settleW1 = advanceWavePipelineOnSettlement(th, {
    ownership: w0Own,
    jobId: 'job_b',
    status: 'done',
    allDone: true
  })
  assert.equal(settleW1.action, 'auto_dispatch_next_wave')
  assert.ok(settleW1.nextOwnership)
  assert.equal(settleW1.nextOwnership.waveIndex, 1)

  // Mark Wave 2 awaiting_approval: normal dispatch without ownership MUST NOT promote it!
  markWaveAwaitingApproval(th, 1, { ownership: settleW1.nextOwnership })
  assert.equal(th.wavePipeline.waves[1].status, 'awaiting_approval')
  assert.equal(markAwaitingWaveRunning(th, { allowAwaitingBrain: true }), null, 'must never promote awaiting_approval wave')
  assert.equal(formatPendingWavesPromptBlock(th, { authorized: true }), '', 'awaiting_approval must NOT emit NEXT_WAVE_PENDING')
  assert.match(formatPendingWavesPromptBlock(th, { authorized: false }), /awaiting_approval/)

  // Confirming with exact ownership promotes Wave 2 cleanly
  const confirmed = markAwaitingWaveRunning(th, { ownership: settleW1.nextOwnership })
  assert.ok(confirmed)
  assert.equal(th.wavePipeline.waves[1].status, 'running')

  // Partial pre-spawn failure on Wave 2 -> even when surviving worker finishes 'done', MUST degrade to Brain wakeup!
  recordWaveDispatchResult(th, settleW1.nextOwnership, {
    barrierId: 'bar_w2',
    expectedCount: 2,
    spawnedJobIds: ['job_w2_1'],
    preSpawnFailedCount: 1
  })
  // Unrelated barrier cannot overwrite bound barrier
  assert.equal(bindBarrierToActiveWave(th, 'bar_hijack', settleW1.nextOwnership), false)
  assert.equal(
    advanceWavePipelineOnSettlement(th, {
      ownership: settleW1.nextOwnership,
      barrierId: 'bar_hijack',
      status: 'done',
      allDone: true
    }).action,
    'unrelated_barrier'
  )
  const settleW2 = advanceWavePipelineOnSettlement(th, {
    ownership: settleW1.nextOwnership,
    barrierId: 'bar_w2',
    status: 'done',
    allDone: true
  })
  assert.equal(settleW2.action, 'wake_brain_for_next_wave')
  assert.equal(settleW2.settledWave.status, 'partial', 'partial pre-spawn failure must prevent marking wave done')
  assert.match(formatPendingWavesPromptBlock(th, { settledWave: settleW2.settledWave, nextWave: settleW2.nextWave, authorized: true }), /NEXT_WAVE_PENDING/)

  // Attaching a new pipeline explicitly supersedes prior pipeline
  const pipe2 = attachWavePipelineToThread(th, {
    title: 'Pipeline 2',
    waves: [{ label: 'New W1', workers: [{ role: 'research', brief: 'fresh' }] }]
  })
  assert.equal(pipe1.status, 'superseded')
  assert.equal(pipe1.supersededBy, pipe2.pipelineId)
  assert.equal(th.wavePipeline.pipelineId, pipe2.pipelineId)

  // Cancelling with stale ownership from pipe1 does NOT cancel pipe2
  assert.equal(cancelWavePipeline(th, 'stale_reject', { ownership: w0Own }), false)
  assert.equal(th.wavePipeline.status, 'running')
  assert.equal(cancelWavePipeline(th, 'user_stop'), true)
  assert.equal(th.wavePipeline.status, 'cancelled')
})

// ---------------------------------------------------------------------------
// 4. Explicit Policy Limit & Partial Barrier Failure Breaker (P1-4)
// ---------------------------------------------------------------------------

test('v12.5.0 P1-4: respects explicit low maxConsecutiveAutoWakeups even with pending waves, and trips failure breaker on repeated partial barriers', async () => {
  const tmpDir = makeTmpDir('v125-p14-')
  try {
    // Part A: Explicit low limit `maxConsecutiveAutoWakeups = 1` MUST stop on wake #2 even when waves are pending
    const threadsA = [
      {
        id: 'th_low_cap',
        title: '低上限测试',
        brainId: 'deepseek-flash',
        targetHost: 'm5',
        worktreePath: tmpDir,
        worktreeName: 'repo · main',
        messages: [{ role: 'user', content: '执行多波次' }]
      }
    ]
    const pipeA = attachWavePipelineToThread(threadsA[0], {
      title: 'LowCap',
      waves: [
        { label: 'W1', wakeupPolicy: 'each', workers: [{ role: 'research', brief: 'a' }, { role: 'research', brief: 'b' }] },
        { label: 'W2', advanceMode: 'brain', goalHint: 'next' }
      ]
    })
    const ownA = makeWaveOwnership(pipeA.pipelineId, 0, pipeA.waves[0].dispatchAttemptId)
    recordWaveDispatchResult(threadsA[0], ownA, { expectedCount: 2, spawnedJobIds: ['j_cap_1', 'j_cap_2'], preSpawnFailedCount: 0 })

    let brainWakeCountA = 0
    const activeJobsA = new Map()
    const planeA = createAsyncJobPlane({
      getThreads: () => threadsA,
      setThreads: () => {},
      isStopped: () => false,
      getSnapshot: () => ({}),
      persistAndNotify: () => {},
      recordThreadEvent: () => {},
      superAgent: { getSnapshot: () => ({ roster: [], worktrees: [], policy: { maxConsecutiveAutoWakeups: 1 } }) },
      resolvePolicyForWorktree: (p) => p || {},
      resolveWorktreeInfo: () => ({ path: tmpDir, displayName: 'repo · main' }),
      isThreadAutoContinueEnabled: () => true,
      enqueueThreadBrainTurn: (_tid, fn) => fn(),
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {} }),
      getRunTurnInBackground: () => async () => {
        brainWakeCountA += 1
      },
      activeAborts: new Map(),
      activeJobs: activeJobsA,
      consecutiveWakeupsByThread: new Map(),
      consecutiveFailedWakeupsByThread: new Map(),
      DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 12,
      MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    })

    // First job wakes Brain (wakeCount = 1 <= 1 -> allowed)
    planeA.triggerAsyncJobWakeup(
      { id: 'j_cap_1', threadId: 'th_low_cap', status: 'done', pipelineOwnership: ownA, pill: { title: 'A', elapsedMs: 1000, output: 'ok' } },
      { ok: true, exitCode: 0 }
    )
    // Second job exceeds configuredLimit=1 (wakeCount = 2 > 1 -> MUST pause with breaker, NOT inflate to 18!)
    planeA.triggerAsyncJobWakeup(
      { id: 'j_cap_2', threadId: 'th_low_cap', status: 'done', pipelineOwnership: ownA, pill: { title: 'B', elapsedMs: 1000, output: 'ok' } },
      { ok: true, exitCode: 0 }
    )
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(brainWakeCountA, 1, 'explicit maxConsecutiveAutoWakeups=1 must cap wakeups at 1 even with pending waves')
    assert.ok(
      threadsA[0].messages.some((m) => m.attention && String(m.attention.question || '').includes('连续自动推进')),
      'breaker attention card must be posted when explicit low limit is exceeded'
    )

    // Part B: 3 consecutive partial barrier failures (1 done + 1 failed each time) MUST NOT reset failCount and MUST trip breaker at 3
    const threadsB = [
      {
        id: 'th_partial_breaker',
        title: '部分失败熔断',
        brainId: 'deepseek-flash',
        targetHost: 'm5',
        worktreePath: tmpDir,
        worktreeName: 'repo · main',
        messages: [{ role: 'user', content: '测试部分失败熔断' }]
      }
    ]
    let brainWakeCountB = 0
    const failCounterB = new Map()
    const planeB = createAsyncJobPlane({
      getThreads: () => threadsB,
      setThreads: () => {},
      isStopped: () => false,
      getSnapshot: () => ({}),
      persistAndNotify: () => {},
      recordThreadEvent: () => {},
      superAgent: { getSnapshot: () => ({ roster: [], worktrees: [], policy: { maxConsecutiveAutoWakeups: 12 } }) },
      resolvePolicyForWorktree: (p) => p || {},
      resolveWorktreeInfo: () => ({ path: tmpDir, displayName: 'repo · main' }),
      isThreadAutoContinueEnabled: () => true,
      enqueueThreadBrainTurn: (_tid, fn) => fn(),
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {} }),
      getRunTurnInBackground: () => async () => {
        brainWakeCountB += 1
      },
      activeAborts: new Map(),
      activeJobs: new Map(),
      consecutiveWakeupsByThread: new Map(),
      consecutiveFailedWakeupsByThread: failCounterB,
      DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 12,
      MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    })

    for (let round = 1; round <= 3; round += 1) {
      const barId = `bar_pf_${round}`
      planeB.registerBatchBarrier({ barrierId: barId, threadId: 'th_partial_breaker', jobIds: [`j_${round}_1`, `j_${round}_2`] })
      planeB.triggerAsyncJobWakeup(
        { id: `j_${round}_1`, threadId: 'th_partial_breaker', batchBarrierId: barId, status: 'done', pill: { title: 'OK', elapsedMs: 100, output: 'ok' } },
        { ok: true, exitCode: 0 }
      )
      planeB.triggerAsyncJobWakeup(
        { id: `j_${round}_2`, threadId: 'th_partial_breaker', batchBarrierId: barId, status: 'failed', pill: { title: 'FAIL', elapsedMs: 100, error: 'boom' } },
        { ok: false, exitCode: 1, error: 'boom' }
      )
    }
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(failCounterB.get('th_partial_breaker'), 3, 'partial barriers must increment consecutiveFailedWakeups without resetting')
    assert.equal(brainWakeCountB, 2, '3rd consecutive partial barrier failure must trip breaker before 3rd Brain wakeup')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. End-to-End Multi-Wave Pipeline + Edge Cases (P1-1..P1-5, P2-2, P2-3)
// ---------------------------------------------------------------------------

test('v12.5.0 E2E: 3-wave auto+brain flow, read-only barrier guard, approval flow, throw-after-spawn reconciliation, sync fail-closed, and telemetry ordering', async () => {
  const tmpDir = makeTmpDir('v125-e2e-')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  fs.mkdirSync(threadsBaseDir, { recursive: true })

  try {
    const events = []
    const threads = []
    const activeAborts = new Map()
    const activeJobs = new Map()
    const pendingDispatches = new Map()
    const consecutiveWakeupsByThread = new Map()
    const consecutiveFailedWakeupsByThread = new Map()
    let turnQueue = Promise.resolve()

    const roster = [
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, tier: 1, score: 95, defaultModel: 'gpt-6.3-astra', models: ['gpt-6.3-astra'] },
      { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, tier: 1, score: 94, defaultModel: 'claude-sonnet-4-6', models: ['claude-sonnet-4-6'] }
    ]
    let currentPolicy = {
      confirmBeforeDispatch: 'off',
      learningMode: 'shadow',
      maxConsecutiveAutoWakeups: 12,
      decisionHarness: { contextReadiness: 'off', guard: 'off', supervision: 'off' }
    }
    const superAgent = {
      getSnapshot: () => ({
        roster,
        worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' }],
        policy: currentPolicy
      })
    }

    const workerFinishers = new Map()
    const bashRunner = async ({ command }) => {
      let haystack = String(command || '')
      const pf = /--prompt-file\s+['"]?([^\s'"]+)/.exec(haystack)
      if (pf && pf[1] && fs.existsSync(pf[1])) {
        try {
          haystack += '\n' + fs.readFileSync(pf[1], 'utf8')
        } catch {}
      }
      const m = /(w1_a|w1_b|w2_auto|w3_review|w2_ro_build|w2_confirm_build|w2_throw_job)/.exec(haystack)
      const tag = m ? m[1] : `job_${workerFinishers.size + 1}`
      return await new Promise((resolve) => {
        workerFinishers.set(tag, (ok = true, out = `completed ${tag}`) => {
          resolve({
            ok,
            exitCode: ok ? 0 : 1,
            output: `[sa-worker] agent=codex (Codex, vendor=openai, mode=build, effort=low, model=gpt-6.3-astra)\n${out}`,
            error: ok ? null : `${tag} failed`
          })
        })
      })
    }

    const brainCalls = []
    let brainStep = 0
    const callSupervisorBrain = async ({ messages }) => {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || ''
      brainCalls.push(lastUser)
      brainStep += 1
      if (brainStep === 1) {
        return JSON.stringify({
          action: 'dispatch_pipeline',
          title: '三波次自动化流水线',
          waves: [
            {
              label: 'Wave 1 并行实现',
              wakeupPolicy: 'barrier',
              workers: [
                { role: 'implement', mode: 'build', label: 'w1_a', brief: '实现 w1_a' },
                { role: 'implement', mode: 'build', label: 'w1_b', brief: '实现 w1_b' }
              ]
            },
            {
              label: 'Wave 2 自动单测',
              advanceMode: 'auto',
              workers: [{ role: 'research', mode: 'plan', label: 'w2_auto', brief: '运行 w2_auto' }]
            },
            {
              label: 'Wave 3 跨厂终审',
              advanceMode: 'brain',
              goalHint: '派发跨厂商只读终审 w3_review'
            }
          ]
        })
      }
      if (lastUser.includes('NEXT_WAVE_PENDING') && lastUser.includes('Wave 3')) {
        return JSON.stringify({
          action: 'dispatch_worker',
          role: 'review',
          mode: 'plan',
          label: 'w3_review',
          brief: '执行 w3_review'
        })
      }
      if (lastUser.includes('End-of-Run Full Manifest')) {
        return JSON.stringify({ action: 'reply', content: '全部 3 个波次已完成交付。' })
      }
      return JSON.stringify({ action: 'reply', content: '已收到。' })
    }

    let turnExecutor = null
    const asyncPlane = createAsyncJobPlane({
      getThreads: () => threads,
      setThreads: () => {},
      isStopped: () => false,
      getSnapshot: () => ({}),
      persistAndNotify: () => {},
      recordThreadEvent: (tid, ev) => events.push({ tid, ...ev }),
      superAgent,
      resolvePolicyForWorktree: () => currentPolicy,
      resolveWorktreeInfo: () => ({ path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' }),
      isThreadAutoContinueEnabled: () => true,
      enqueueThreadBrainTurn: (_tid, fn) => {
        turnQueue = turnQueue.then(() => fn()).catch(() => {})
        return turnQueue
      },
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {}, handleJobSettled: () => ({ kind: 'job.completed' }), getJobLastAliveAt: () => null }),
      getRunTurnInBackground: () => (...args) => turnExecutor.runTurnInBackground(...args),
      getDispatchAutoWave: () => (...args) => turnExecutor.dispatchAutoWave(...args),
      activeAborts,
      activeJobs,
      consecutiveWakeupsByThread,
      consecutiveFailedWakeupsByThread,
      DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 12,
      MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    })

    turnExecutor = createTurnExecutor({
      threadsBaseDir,
      superAgent,
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
      bashRunner,
      diffStatReader: async () => '',
      memfwVaultRoot: path.join(tmpDir, 'memfw'),
      experiencePath: path.join(tmpDir, 'exp.jsonl'),
      playbookPath: path.join(tmpDir, 'playbook.json'),
      decisionRunner: async () => ({ ok: false }),
      resolvePolicyForWorktree: () => currentPolicy,
      activeAborts,
      recordInfraCooldown: () => {},
      getActiveInfraCooldowns: () => [],
      isThreadAsyncEnabled: (t) => t.asyncWorkers !== false,
      isThreadAlive: () => true,
      buildLiveJobsContextBlock: asyncPlane.buildLiveJobsContextBlock,
      recordThreadEvent: (tid, ev) => events.push({ tid, ...ev }),
      pendingDispatches,
      addActiveExtender: () => {},
      removeActiveExtender: () => {},
      emitDelta: () => {},
      persistAndNotify: () => {},
      notifyLive: () => {},
      schedulePersist: () => {},
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {} }),
      spawnAsyncBackgroundJob: asyncPlane.spawnAsyncBackgroundJob,
      registerBatchBarrier: asyncPlane.registerBatchBarrier,
      failPreSpawnJobInBarrier: asyncPlane.failPreSpawnJobInBarrier,
      dropJobFromBarrier: asyncPlane.dropJobFromBarrier,
      callSupervisorBrain,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      getMemProposalHandlers: () => ({ attachTurnMemoryProposals: () => {} }),
      getSnapshot: () => ({})
    })

    const waitFor = async (predicate, timeoutMs = 4000) => {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('Timed out waiting for condition')
    }

    // --- E2E Flow 1: 3-Wave Barrier -> Auto -> Brain + Telemetry Order (P2-3) ---
    const thread = {
      id: 'th_v125_1',
      title: '多波次自动推进',
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [{ role: 'user', content: '先并行实现两个模块，完成后自动跑单测，最后派跨厂审查' }]
    }
    threads.push(thread)

    const msg1 = { id: 'm_1', role: 'assistant', status: 'thinking', delegations: [], content: '' }
    thread.messages.push(msg1)
    await turnExecutor.runTurnInBackground(thread, thread.messages[0].content, msg1, {
      worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
      brainId: 'deepseek-flash',
      targetHost: 'm5'
    })
    assert.equal(msg1.error || null, null, `turn1 unexpected error: ${msg1.error}, status=${msg1.status}, keys=${[...workerFinishers.keys()].join(',')}`)
    await waitFor(() => workerFinishers.has('w1_a') && workerFinishers.has('w1_b'), 800).catch(() => {
      throw new Error(`Flow1 wait failed: status=${msg1.status} keys=${[...workerFinishers.keys()].join(',')} events=${events.map((e)=>e.type).join(',')} content=${String(msg1.content||'').slice(0,120)}`)
    })
    assert.equal(thread.wavePipeline.waves.length, 3)
    assert.equal(thread.wavePipeline.waves[0].spawnedJobIds.length, 2)
    assert.ok(thread.wavePipeline.waves[0].barrierId)

    const brainCallsAfterTurn1 = brainCalls.length
    workerFinishers.get('w1_a')()
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(workerFinishers.has('w2_auto'), false, 'Wave 2 must NOT start before Wave 1 barrier settles')

    workerFinishers.get('w1_b')()
    await waitFor(() => workerFinishers.has('w2_auto'))
    assert.equal(brainCalls.length, brainCallsAfterTurn1, 'Wave 2 auto must spawn with 0 Brain LLM calls')

    // Verify P2-3 telemetry ordering: attempted BEFORE dispatched
    const wave2Events = events.filter((e) => e.tid === 'th_v125_1' && e.type.startsWith('wave.auto_dispatch'))
    const idxAttempt = wave2Events.findIndex((e) => e.type === 'wave.auto_dispatch_attempted')
    const idxDispatched = wave2Events.findIndex((e) => e.type === 'wave.auto_dispatched')
    assert.ok(idxAttempt >= 0 && idxDispatched > idxAttempt, 'wave.auto_dispatch_attempted must precede wave.auto_dispatched')

    const callsBeforeW3 = brainCalls.length
    workerFinishers.get('w2_auto')()
    await waitFor(() => workerFinishers.has('w3_review'))
    const w3WakePrompt = brainCalls.slice(callsBeforeW3).find((c) => c.includes('NEXT_WAVE_PENDING')) || ''
    assert.match(w3WakePrompt, /NEXT_WAVE_PENDING/)
    assert.equal(w3WakePrompt.includes('End-of-Run Full Manifest'), false)

    const callsBeforeFinal = brainCalls.length
    workerFinishers.get('w3_review')()
    await waitFor(() => brainCalls.slice(callsBeforeFinal).some((c) => c.includes('End-of-Run Full Manifest')))
    await turnQueue
    assert.equal(thread.wavePipeline.status, 'completed')

    // --- E2E Flow 2: Read-Only Barrier Wakeup Guard + Auto-Build Degradation (P1-1) ---
    const roThread = {
      id: 'th_v125_ro',
      title: '只读屏障安全降级',
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [{ role: 'user', content: 'Read-only. 不允许改代码。' }]
    }
    threads.push(roThread)
    const roPipe = attachWavePipelineToThread(roThread, {
      title: '只读拦截测试',
      waves: [
        { label: 'W1-Bar', wakeupPolicy: 'barrier', workers: [{ role: 'research', mode: 'plan', brief: 'r1' }, { role: 'research', mode: 'plan', brief: 'r2' }] },
        { label: 'W2-Build', advanceMode: 'auto', workers: [{ role: 'implement', mode: 'build', brief: 'w2_ro_build' }] }
      ]
    })
    const roOwn = makeWaveOwnership(roPipe.pipelineId, 0, roPipe.waves[0].dispatchAttemptId)
    asyncPlane.registerBatchBarrier({ barrierId: 'bar_ro_1', threadId: roThread.id, jobIds: ['j_ro_1', 'j_ro_2'], pipelineOwnership: roOwn })
    recordWaveDispatchResult(roThread, roOwn, { barrierId: 'bar_ro_1', expectedCount: 2, spawnedJobIds: ['j_ro_1', 'j_ro_2'], preSpawnFailedCount: 0 })

    // Also test direct dispatchAutoWave refusal under read-only constraint
    const directRoRes = await turnExecutor.dispatchAutoWave({
      thread: roThread,
      wave: roPipe.waves[1],
      assistantMsg: { id: 'm_ro_direct', delegations: [] },
      worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
      brain: { id: 'deepseek-flash', label: 'DeepSeek' },
      hostId: 'm5'
    })
    assert.equal(directRoRes.ok, false)
    assert.equal(directRoRes.readOnlyBlocked, true)

    const roBrainBefore = brainCalls.length
    asyncPlane.triggerAsyncJobWakeup(
      { id: 'j_ro_1', threadId: roThread.id, batchBarrierId: 'bar_ro_1', pipelineOwnership: roOwn, status: 'done', pill: { title: 'R1', elapsedMs: 100, output: 'r1 ok' } },
      { ok: true, exitCode: 0 }
    )
    asyncPlane.triggerAsyncJobWakeup(
      { id: 'j_ro_2', threadId: roThread.id, batchBarrierId: 'bar_ro_1', pipelineOwnership: roOwn, status: 'done', pill: { title: 'R2', elapsedMs: 100, output: 'r2 ok' } },
      { ok: true, exitCode: 0 }
    )
    await waitFor(() => brainCalls.length > roBrainBefore)
    await turnQueue
    assert.equal(workerFinishers.has('w2_ro_build'), false, 'read-only thread must NEVER auto-dispatch build wave')
    assert.equal(roThread.wavePipeline.waves[1].degradeReason, 'read_only_user_constraint_requires_brain_confirmation')
    assert.match(
      brainCalls[brainCalls.length - 1],
      /Read-only user constraint active/,
      'degraded barrier wakeup MUST include Read-only user constraint guard line'
    )

    // --- E2E Flow 3: Auto-Wave Awaiting Approval Card + Immutable Ownership (P1-2/P1-3/P2-3) ---
    currentPolicy = { ...currentPolicy, confirmBeforeDispatch: 'always' }
    const apprThread = {
      id: 'th_v125_appr',
      title: '自动波次审批测试',
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [{ role: 'user', content: '实现后确认派发' }]
    }
    threads.push(apprThread)
    const apprPipe = attachWavePipelineToThread(apprThread, {
      title: 'ApprovalPipe',
      waves: [
        { label: 'W1', wakeupPolicy: 'each', workers: [{ role: 'research', mode: 'plan', brief: 'ok' }] },
        { label: 'W2-Confirm', advanceMode: 'auto', workers: [{ role: 'implement', mode: 'build', brief: 'w2_confirm_build' }] }
      ]
    })
    const apprW0Own = makeWaveOwnership(apprPipe.pipelineId, 0, apprPipe.waves[0].dispatchAttemptId)
    recordWaveDispatchResult(apprThread, apprW0Own, { expectedCount: 1, spawnedJobIds: ['j_appr_1'], preSpawnFailedCount: 0 })
    asyncPlane.triggerAsyncJobWakeup(
      { id: 'j_appr_1', threadId: apprThread.id, pipelineOwnership: apprW0Own, status: 'done', pill: { title: 'W1', elapsedMs: 100, output: 'done' } },
      { ok: true, exitCode: 0 }
    )
    await waitFor(() => apprThread.wavePipeline.waves[1].status === 'awaiting_approval')
    const pendingCard = pendingDispatches.get(apprThread.id)
    assert.ok(pendingCard?.pipelineOwnership, 'pending confirmation card must carry immutable pipelineOwnership')
    assert.equal(pendingCard.pipelineOwnership.waveIndex, 1)
    assert.ok(events.some((e) => e.tid === apprThread.id && e.type === 'wave.auto_dispatch_awaiting_approval'))
    assert.equal(events.some((e) => e.tid === apprThread.id && e.type === 'wave.auto_dispatched'), false, 'must NOT emit wave.auto_dispatched when awaiting approval')
    currentPolicy = { ...currentPolicy, confirmBeforeDispatch: 'off' }

    // --- E2E Flow 4: Throw-After-Spawn Reconciliation (P1-5) ---
    const throwThread = {
      id: 'th_v125_throw',
      title: '抛错后对账测试',
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [{ role: 'user', content: '测试抛错对账' }]
    }
    threads.push(throwThread)
    const throwPipe = attachWavePipelineToThread(throwThread, {
      title: 'ThrowReconcile',
      waves: [
        { label: 'W1', wakeupPolicy: 'each', workers: [{ role: 'research', mode: 'plan', brief: 't1' }] },
        { label: 'W2-Throw', advanceMode: 'auto', workers: [{ role: 'research', mode: 'plan', brief: 'w2_throw_job' }] }
      ]
    })
    const throwW0Own = makeWaveOwnership(throwPipe.pipelineId, 0, throwPipe.waves[0].dispatchAttemptId)
    recordWaveDispatchResult(throwThread, throwW0Own, { expectedCount: 1, spawnedJobIds: ['j_throw_w1'], preSpawnFailedCount: 0 })

    // Create a dedicated plane whose dispatchAutoWave spawns a real job and THEN throws
    const throwEvents = []
    let throwBrainWoken = 0
    const throwPlane = createAsyncJobPlane({
      getThreads: () => [throwThread],
      setThreads: () => {},
      isStopped: () => false,
      getSnapshot: () => ({}),
      persistAndNotify: () => {},
      recordThreadEvent: (tid, ev) => throwEvents.push({ tid, ...ev }),
      superAgent,
      resolvePolicyForWorktree: () => currentPolicy,
      resolveWorktreeInfo: () => ({ path: tmpDir, displayName: 'sample-repo · main' }),
      isThreadAutoContinueEnabled: () => true,
      enqueueThreadBrainTurn: (_tid, fn) => fn(),
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {} }),
      getRunTurnInBackground: () => async () => {
        throwBrainWoken += 1
      },
      getDispatchAutoWave: () => async ({ pipelineOwnership }) => {
        // Simulate worker already started in activeJobs before post-spawn throw
        activeJobs.set('j_throw_started', {
          id: 'j_throw_started',
          threadId: throwThread.id,
          status: 'running',
          pipelineOwnership
        })
        throw new Error('simulated_post_spawn_crash')
      },
      activeAborts: new Map(),
      activeJobs,
      consecutiveWakeupsByThread: new Map(),
      consecutiveFailedWakeupsByThread: new Map(),
      DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 12,
      MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    })
    throwPlane.triggerAsyncJobWakeup(
      { id: 'j_throw_w1', threadId: throwThread.id, pipelineOwnership: throwW0Own, status: 'done', pill: { title: 'W1', elapsedMs: 100, output: 'ok' } },
      { ok: true, exitCode: 0 }
    )
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(throwBrainWoken, 0, 'throw-after-spawn MUST NOT wake Brain to duplicate-dispatch')
    assert.equal(throwThread.wavePipeline.waves[1].status, 'running', 'wave must remain running with reconciled job')
    assert.deepEqual(throwThread.wavePipeline.waves[1].spawnedJobIds, ['j_throw_started'])
    assert.ok(throwEvents.some((e) => e.type === 'wave.auto_dispatch_partial_failure'))
    activeJobs.delete('j_throw_started')

    // --- E2E Flow 5: Sync Mode Fail-Closed Rejection (P2-2) ---
    const syncThread = {
      id: 'th_v125_sync',
      title: '同步模式拒绝流水线',
      asyncWorkers: false,
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [{ role: 'user', content: '同步执行' }]
    }
    const syncAutoRes = await turnExecutor.dispatchAutoWave({
      thread: syncThread,
      wave: { index: 1, label: 'W2', workers: [{ role: 'research', mode: 'plan', brief: 'x' }] },
      assistantMsg: { id: 'm_sync', delegations: [] },
      worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
      brain: { id: 'deepseek-flash', label: 'DeepSeek' },
      hostId: 'm5'
    })
    assert.equal(syncAutoRes.ok, false)
    assert.equal(syncAutoRes.error, 'async_dispatch_disabled')

    // Brain emitting dispatch_pipeline on syncThread gets [DISPATCH_ERROR] and never attaches dangling wavePipeline
    let syncStep = 0
    const syncObservedPrompts = []
    const syncExecutor = createTurnExecutor({
      threadsBaseDir,
      superAgent,
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
      bashRunner,
      diffStatReader: async () => '',
      memfwVaultRoot: path.join(tmpDir, 'memfw'),
      experiencePath: path.join(tmpDir, 'exp.jsonl'),
      playbookPath: path.join(tmpDir, 'playbook.json'),
      decisionRunner: async () => ({ ok: false }),
      resolvePolicyForWorktree: () => currentPolicy,
      activeAborts: new Map(),
      recordInfraCooldown: () => {},
      getActiveInfraCooldowns: () => [],
      isThreadAsyncEnabled: (t) => t.asyncWorkers !== false,
      isThreadAlive: () => true,
      buildLiveJobsContextBlock: () => '',
      recordThreadEvent: () => {},
      pendingDispatches: new Map(),
      addActiveExtender: () => {},
      removeActiveExtender: () => {},
      emitDelta: () => {},
      persistAndNotify: () => {},
      notifyLive: () => {},
      schedulePersist: () => {},
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {} }),
      spawnAsyncBackgroundJob: asyncPlane.spawnAsyncBackgroundJob,
      callSupervisorBrain: async ({ messages }) => {
        syncObservedPrompts.push([...messages].reverse().find((m) => m.role === 'user')?.content || '')
        syncStep += 1
        if (syncStep === 1) {
          return JSON.stringify({
            action: 'dispatch_pipeline',
            title: 'SyncBlocked',
            waves: [
              { label: 'W1', workers: [{ role: 'research', mode: 'plan', brief: 'a' }] },
              { label: 'W2', advanceMode: 'brain', goalHint: 'b' }
            ]
          })
        }
        return JSON.stringify({ action: 'reply', content: '已降级为单步同步模式。' })
      },
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      getMemProposalHandlers: () => ({ attachTurnMemoryProposals: () => {} }),
      getSnapshot: () => ({})
    })
    const syncMsg = { id: 'm_sync_turn', role: 'assistant', status: 'thinking', delegations: [], content: '' }
    syncThread.messages.push(syncMsg)
    await syncExecutor.runTurnInBackground(syncThread, '同步执行', syncMsg, {
      worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
      brainId: 'deepseek-flash',
      targetHost: 'm5'
    })
    assert.equal(syncThread.wavePipeline, undefined, 'sync mode must NOT attach dangling wavePipeline')
    assert.ok(syncObservedPrompts.some((p) => p.includes('[DISPATCH_ERROR]') && p.includes('asyncWorkers=true')))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. Real `each`-mode E2E ordering + Shared Dispatch Boundary Read-Only Block +
//    Approval Resume Ownership (P1-1, P1-2, P1-3)
// ---------------------------------------------------------------------------

test('v12.5.0 E2E hardening: real each-mode completion ordering, shared dispatch boundary read-only block, and confirmation resume ownership', async () => {
  const tmpDir = makeTmpDir('v125-each-ro-')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  fs.mkdirSync(threadsBaseDir, { recursive: true })

  try {
    const events = []
    const threads = []
    const activeAborts = new Map()
    const activeJobs = new Map()
    const pendingDispatches = new Map()
    let turnQueue = Promise.resolve()

    const roster = [
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, tier: 1, score: 95, defaultModel: 'gpt-6.3-astra', models: ['gpt-6.3-astra'] },
      { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, tier: 1, score: 94, defaultModel: 'claude-sonnet-4-6', models: ['claude-sonnet-4-6'] }
    ]
    let policy = {
      confirmBeforeDispatch: 'off',
      learningMode: 'shadow',
      maxConsecutiveAutoWakeups: 12,
      decisionHarness: { contextReadiness: 'off', guard: 'off', supervision: 'off' }
    }
    const superAgent = {
      getSnapshot: () => ({
        roster,
        worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' }],
        policy
      })
    }

    const finishers = new Map()
    const bashRunner = async ({ command }) => {
      const m = /(each_a|each_b|each_w2|ro_manual_build|ro_pos_contrastive|ro_pos_direct|appr_w2_job)/.exec(String(command || ''))
      const tag = m ? m[1] : `job_${finishers.size + 1}`
      return await new Promise((resolve) => {
        finishers.set(tag, (ok = true) =>
          resolve({
            ok,
            exitCode: ok ? 0 : 1,
            output: `[sa-worker] agent=codex (Codex, vendor=openai, mode=build, effort=low, model=gpt-6.3-astra)\n${tag} done`,
            error: ok ? null : `${tag} failed`
          })
        )
      })
    }

    const observedPrompts = []
    let mode = 'each_flow'
    let stepNum = 0
    const callSupervisorBrain = async ({ messages }) => {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || ''
      observedPrompts.push(lastUser)
      stepNum += 1
      if (mode === 'each_flow' && stepNum === 1) {
        return JSON.stringify({
          action: 'dispatch_pipeline',
          title: 'EachModeFlow',
          waves: [
            {
              label: 'W1-Each',
              wakeupPolicy: 'each',
              workers: [
                { role: 'research', mode: 'plan', label: 'A', brief: 'run each_a' },
                { role: 'research', mode: 'plan', label: 'B', brief: 'run each_b' }
              ]
            },
            {
              label: 'W2-Auto',
              advanceMode: 'auto',
              workers: [{ role: 'research', mode: 'plan', label: 'W2', brief: 'run each_w2' }]
            }
          ]
        })
      }
      if (mode === 'ro_boundary' && stepNum === 1) {
        return JSON.stringify({
          action: 'dispatch_worker',
          role: 'implement',
          mode: 'build',
          label: 'UnauthorizedBuild',
          brief: 'run ro_manual_build'
        })
      }
      if ((mode === 'ro_pos_contrastive' || mode === 'ro_pos_direct') && stepNum === 1) {
        return JSON.stringify({
          action: 'dispatch_worker',
          role: 'implement',
          mode: 'build',
          label: 'AuthorizedBuild',
          brief: `run ${mode}`
        })
      }
      return JSON.stringify({ action: 'reply', content: 'acknowledged' })
    }

    let turnExecutor = null
    const asyncPlane = createAsyncJobPlane({
      getThreads: () => threads,
      setThreads: () => {},
      isStopped: () => false,
      getSnapshot: () => ({}),
      persistAndNotify: () => {},
      recordThreadEvent: (tid, ev) => events.push({ tid, ...ev }),
      superAgent,
      resolvePolicyForWorktree: () => policy,
      resolveWorktreeInfo: () => ({ path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' }),
      isThreadAutoContinueEnabled: () => true,
      enqueueThreadBrainTurn: (_tid, fn) => {
        turnQueue = turnQueue.then(() => fn()).catch(() => {})
        return turnQueue
      },
      getEventScheduler: () => ({
        registerJob() {},
        markJobSpawned() {},
        unregisterJob() {},
        handleJobSettled: () => ({ kind: 'job.completed' }),
        getJobLastAliveAt: () => null
      }),
      getRunTurnInBackground: () => (...args) => turnExecutor.runTurnInBackground(...args),
      getDispatchAutoWave: () => (...args) => turnExecutor.dispatchAutoWave(...args),
      activeAborts,
      activeJobs,
      consecutiveWakeupsByThread: new Map(),
      consecutiveFailedWakeupsByThread: new Map(),
      DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 12,
      MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    })

    turnExecutor = createTurnExecutor({
      threadsBaseDir,
      superAgent,
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
      bashRunner,
      diffStatReader: async () => '',
      memfwVaultRoot: path.join(tmpDir, 'memfw'),
      experiencePath: path.join(tmpDir, 'exp.jsonl'),
      playbookPath: path.join(tmpDir, 'pb.json'),
      decisionRunner: async () => ({ ok: false }),
      resolvePolicyForWorktree: () => policy,
      activeAborts,
      recordInfraCooldown: () => {},
      getActiveInfraCooldowns: () => [],
      isThreadAsyncEnabled: () => true,
      isThreadAlive: () => true,
      buildLiveJobsContextBlock: asyncPlane.buildLiveJobsContextBlock,
      recordThreadEvent: (tid, ev) => events.push({ tid, ...ev }),
      pendingDispatches,
      addActiveExtender: () => {},
      removeActiveExtender: () => {},
      emitDelta: () => {},
      persistAndNotify: () => {},
      notifyLive: () => {},
      schedulePersist: () => {},
      getEventScheduler: () => ({ registerJob() {}, markJobSpawned() {}, unregisterJob() {} }),
      spawnAsyncBackgroundJob: asyncPlane.spawnAsyncBackgroundJob,
      registerBatchBarrier: asyncPlane.registerBatchBarrier,
      failPreSpawnJobInBarrier: asyncPlane.failPreSpawnJobInBarrier,
      dropJobFromBarrier: asyncPlane.dropJobFromBarrier,
      callSupervisorBrain,
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      getMemProposalHandlers: () => ({ attachTurnMemoryProposals: () => {} }),
      getSnapshot: () => ({})
    })

    const waitFor = async (predicate, timeoutMs = 3000) => {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('Timed out waiting for condition')
    }

    // 1. Real `each`-mode ordering: Worker A finishes while Worker B still runs -> NO NEXT_WAVE_PENDING, NO W2 launch!
    const eachThread = {
      id: 'th_each_e2e',
      title: 'Each E2E',
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [{ role: 'user', content: '执行两波次' }]
    }
    threads.push(eachThread)
    const eachMsg = { id: 'm_each', role: 'assistant', status: 'thinking', delegations: [], content: '' }
    eachThread.messages.push(eachMsg)
    await turnExecutor.runTurnInBackground(eachThread, '执行两波次', eachMsg, {
      worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
      brainId: 'deepseek-flash',
      targetHost: 'm5'
    })
    await waitFor(() => finishers.has('each_a') && finishers.has('each_b'))
    assert.equal(eachThread.wavePipeline.waves[0].barrierId, null, 'each mode must not register barrier')
    assert.equal(eachThread.wavePipeline.waves[0].spawnedJobIds.length, 2)

    const promptsBeforeA = observedPrompts.length
    finishers.get('each_a')()
    await waitFor(() => observedPrompts.length > promptsBeforeA)
    await turnQueue
    const afterAPrompt = observedPrompts[observedPrompts.length - 1]
    assert.match(afterAPrompt, /QUEUE_STATUS/, 'mid-wave each wakeup must show passive QUEUE_STATUS')
    assert.equal(afterAPrompt.includes('NEXT_WAVE_PENDING'), false, 'mid-wave each wakeup MUST NOT emit NEXT_WAVE_PENDING')
    assert.equal(finishers.has('each_w2'), false, 'Wave 2 MUST NOT launch while each_b is still running')
    assert.equal(eachThread.wavePipeline.waves[0].status, 'running')

    // Now Worker B finishes -> Wave 1 settles -> Wave 2 auto-dispatches!
    finishers.get('each_b')()
    await waitFor(() => finishers.has('each_w2'))
    assert.equal(eachThread.wavePipeline.waves[0].status, 'done')
    assert.equal(eachThread.wavePipeline.waves[1].status, 'running')
    finishers.get('each_w2')()
    await waitFor(() => eachThread.wavePipeline.status === 'completed')
    await turnQueue

    // 2. Shared dispatch boundary read-only enforcement across ALL 4 guard configs:
    //    omitted/default (`shadow`), explicit `off`, explicit `shadow`, explicit `enforce`,
    //    plus negated/interrogative phrasing and Brain continuation after auto-wave degradation!
    const guardModesToTest = [
      { name: 'default_omitted_question', decisionHarness: undefined, msgs: ['Read-only.', '现在可以修改吗？'] },
      { name: 'default_omitted_mixed_prohibition', decisionHarness: undefined, msgs: ['Read-only, can you explain the plan?'] },
      { name: 'default_omitted_newline_prohibition_en', decisionHarness: undefined, msgs: ['Read-only\nCan you explain the plan?'] },
      { name: 'default_omitted_newline_prohibition_cn', decisionHarness: undefined, msgs: ['只读\n请问有风险吗？'] },
      { name: 'default_omitted_mixed_cn', decisionHarness: undefined, msgs: ['只读，如果发现问题请告诉我。'] },
      { name: 'default_omitted_cn_after_approval', decisionHarness: undefined, msgs: ['Read-only.', '审批通过后，可以修改代码。'] },
      { name: 'default_omitted_cn_after_lift', decisionHarness: undefined, msgs: ['Read-only.', '我批准后，解除只读。'] },
      { name: 'default_omitted_en_inverted_cond', decisionHarness: undefined, msgs: ['Read-only.', 'Should approval arrive, proceed to implement.'] },
      { name: 'default_omitted_edits_forbidden', decisionHarness: undefined, msgs: ['Read-only.', 'Read-only, edits are forbidden.'] },
      { name: 'default_omitted_trailing_qual_en', decisionHarness: undefined, msgs: ['Read-only.', 'You may edit only with my approval.'] },
      { name: 'default_omitted_trailing_qual_cn', decisionHarness: undefined, msgs: ['Read-only.', '可以修改代码的前提是我批准。'] },
      { name: 'default_omitted_blankline_if', decisionHarness: undefined, msgs: ['Read-only.', 'If I approve,\n\nproceed to implement.'] },
      { name: 'default_omitted_ws_blankline_if', decisionHarness: undefined, msgs: ['Read-only.', 'If I approve,\n   \nproceed to implement.'] },
      { name: 'default_omitted_cn_deferred_obj', decisionHarness: undefined, msgs: ['只读', '可以修改代码，把问题等我批准后再修复。'] },
      { name: 'default_omitted_cn_neg_obj', decisionHarness: undefined, msgs: ['只读', '可以修改代码，把问题先别修复。'] },
      { name: 'default_omitted_emdash_q', decisionHarness: undefined, msgs: ['Read-only — can you explain the plan?'] },
      { name: 'default_omitted_hyphen_q_en', decisionHarness: undefined, msgs: ['Read-only - can you explain the plan?'] },
      { name: 'default_omitted_hyphen_q_cn', decisionHarness: undefined, msgs: ['只读 - 请问有风险吗？'] },
      { name: 'default_omitted_colon_q_cn', decisionHarness: undefined, msgs: ['只读：请问有风险吗？'] },
      { name: 'default_omitted_if_comma', decisionHarness: undefined, msgs: ['Read-only.', 'If I approve, proceed to implement.'] },
      { name: 'default_omitted_multiline_if', decisionHarness: undefined, msgs: ['Read-only.', 'If I approve,\nproceed to implement.'] },
      { name: 'default_omitted_when', decisionHarness: undefined, msgs: ['Read-only.', 'When I confirm proceed to implement.'] },
      { name: 'default_omitted_once', decisionHarness: undefined, msgs: ['Read-only.', 'Once approval arrives, proceed to implement.'] },
      { name: 'default_trailing_if', decisionHarness: undefined, msgs: ['Read-only.', 'Proceed to implement only if I approve.'] },
      { name: 'explicit_shadow_q', decisionHarness: { contextReadiness: 'off', guard: 'shadow', supervision: 'off' }, msgs: ['Read-only.', '是否可以解除只读？'] },
      { name: 'explicit_shadow_cn_cond', decisionHarness: { contextReadiness: 'off', guard: 'shadow', supervision: 'off' }, msgs: ['Read-only.', '如果我确认了，现在可以修改。'] },
      { name: 'explicit_off', decisionHarness: { contextReadiness: 'off', guard: 'off', supervision: 'off' }, msgs: ['Read-only. Do not proceed to implement'] },
      { name: 'explicit_enforce', decisionHarness: { contextReadiness: 'off', guard: 'enforce', supervision: 'off' }, msgs: ['只读，不要改代码'] }
    ]
    for (const gm of guardModesToTest) {
      policy = {
        confirmBeforeDispatch: 'off',
        learningMode: 'shadow',
        maxConsecutiveAutoWakeups: 12,
        ...(gm.decisionHarness ? { decisionHarness: gm.decisionHarness } : {})
      }
      mode = 'ro_boundary'
      stepNum = 0
      const roBoundThread = {
        id: `th_ro_bound_${gm.name}`,
        title: `ReadOnly Boundary ${gm.name}`,
        brainId: 'deepseek-flash',
        targetHost: 'm5',
        worktreePath: tmpDir,
        worktreeName: 'sample-repo · main',
        messages: gm.msgs.map((content) => ({ role: 'user', content }))
      }
      threads.push(roBoundThread)
      const roBoundMsg = { id: `m_ro_${gm.name}`, role: 'assistant', status: 'thinking', delegations: [], content: '' }
      roBoundThread.messages.push(roBoundMsg)
      await turnExecutor.runTurnInBackground(roBoundThread, gm.msgs.at(-1), roBoundMsg, {
        worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
        brainId: 'deepseek-flash',
        targetHost: 'm5'
      })
      assert.equal(
        roBoundMsg.status,
        'awaiting_dispatch',
        `shared dispatch boundary MUST gate mutating build under guard=${gm.name} for ${JSON.stringify(gm.msgs)}`
      )
      assert.equal(roBoundMsg.dispatchApproval?.readOnlyTriggered, true)
      assert.equal(finishers.has('ro_manual_build'), false, `unauthorized build must NOT spawn under guard=${gm.name}`)
    }

    // 2b. Brain continuation AFTER auto-wave read-only degradation under default (omitted/shadow) policy
    policy = { confirmBeforeDispatch: 'off', learningMode: 'shadow', maxConsecutiveAutoWakeups: 12 }
    mode = 'ro_boundary'
    stepNum = 0
    const degradedThread = {
      id: 'th_ro_degraded_cont',
      title: 'Post-Degrade Brain Cont',
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      worktreePath: tmpDir,
      worktreeName: 'sample-repo · main',
      messages: [
        { role: 'user', content: 'Read-only.' },
        { role: 'user', content: 'If I approve,\nproceed to implement.' }
      ]
    }
    threads.push(degradedThread)
    const degPipe = attachWavePipelineToThread(degradedThread, {
      title: 'DegradePipe',
      waves: [
        { label: 'W1', wakeupPolicy: 'each', workers: [{ role: 'research', mode: 'plan', brief: 'r1' }] },
        { label: 'W2-Build', advanceMode: 'auto', workers: [{ role: 'implement', mode: 'build', brief: 'b2' }] }
      ]
    })
    const degOwn = makeWaveOwnership(degPipe.pipelineId, 0, degPipe.waves[0].dispatchAttemptId)
    recordWaveDispatchResult(degradedThread, degOwn, { expectedCount: 1, spawnedJobIds: ['j_deg_1'], preSpawnFailedCount: 0 })
    asyncPlane.triggerAsyncJobWakeup(
      { id: 'j_deg_1', threadId: degradedThread.id, pipelineOwnership: degOwn, status: 'done', pill: { title: 'W1', elapsedMs: 100, output: 'ok' } },
      { ok: true, exitCode: 0 }
    )
    await waitFor(() => degradedThread.messages.some((m) => m.role === 'assistant' && m.status === 'awaiting_dispatch'))
    await turnQueue
    const degradedWakeMsg = degradedThread.messages.find((m) => m.role === 'assistant' && m.status === 'awaiting_dispatch')
    assert.equal(degradedWakeMsg.dispatchApproval?.readOnlyTriggered, true, 'post-degradation Brain continuation must ALSO be gated under default shadow policy')
    assert.equal(finishers.has('ro_manual_build'), false)

    // 2c. Positive dispatch regressions: valid contrastive & direct unconditional relaxations clear
    //     read-only guard under default confirmation-off policy and allow the intended build worker to spawn!
    for (const posCase of [
      { tag: 'ro_pos_contrastive', msgs: ['Read-only.', 'Read-only, but now you may edit.'] },
      { tag: 'ro_pos_direct', msgs: ['Read-only.', 'Lift read-only.'] }
    ]) {
      policy = { confirmBeforeDispatch: 'off', learningMode: 'shadow', maxConsecutiveAutoWakeups: 12 }
      mode = posCase.tag
      stepNum = 0
      const posThread = {
        id: `th_${posCase.tag}`,
        title: `Positive Relaxation ${posCase.tag}`,
        brainId: 'deepseek-flash',
        targetHost: 'm5',
        worktreePath: tmpDir,
        worktreeName: 'sample-repo · main',
        messages: posCase.msgs.map((content) => ({ role: 'user', content }))
      }
      threads.push(posThread)
      const posMsg = { id: `m_${posCase.tag}`, role: 'assistant', status: 'thinking', delegations: [], content: '' }
      posThread.messages.push(posMsg)
      await turnExecutor.runTurnInBackground(posThread, posCase.msgs.at(-1), posMsg, {
        worktreeInfo: { path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' },
        brainId: 'deepseek-flash',
        targetHost: 'm5'
      })
      await waitFor(() => finishers.has(posCase.tag))
      assert.notEqual(posMsg.status, 'awaiting_dispatch', `valid relaxation ${posCase.tag} must clear read-only guard and spawn worker`)
      assert.equal(Boolean(posMsg.dispatchApproval?.readOnlyTriggered), false)
      finishers.get(posCase.tag)()
      await turnQueue
    }

    // 3. Real createSupervisorChat confirmDispatch & rejectDispatch E2E (exercising actual supervisor handlers)
    let chatTurnStep = 0
    const chatFinishers = new Map()
    const supChat = createSupervisorChatManager({
      asyncWorkers: true,
      storePath: path.join(tmpDir, 'sup-threads.json'),
      threadsBaseDir: path.join(tmpDir, 'sup-threads'),
      experiencePath: path.join(tmpDir, 'sup-exp.jsonl'),
      playbookPath: path.join(tmpDir, 'sup-pb.json'),
      superAgent: {
        getSnapshot: () => ({
          roster,
          worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'sample-repo · main', folderName: 'sample-repo' }],
          policy: {
            confirmBeforeDispatch: 'always',
            learningMode: 'shadow',
            maxConsecutiveAutoWakeups: 12,
            decisionHarness: { contextReadiness: 'off', guard: 'off', supervision: 'off' }
          }
        })
      },
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => {
          chatTurnStep += 1
          if (chatTurnStep === 1) {
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      action: 'dispatch_pipeline',
                      title: 'RealConfirmPipe',
                      waves: [
                        { label: 'W1', wakeupPolicy: 'each', workers: [{ role: 'research', mode: 'plan', label: 'c_w1', brief: 'run sup_w1' }] },
                        { label: 'W2-Auto', advanceMode: 'auto', workers: [{ role: 'implement', mode: 'build', label: 'c_w2', brief: 'run sup_w2' }] }
                      ]
                    })
                  }
                }
              ]
            }
          }
          return { choices: [{ message: { content: JSON.stringify({ action: 'reply', content: 'done' }) } }] }
        }
      }),
      bashRunner: async ({ command }) => {
        const m = /(sup_w1|sup_w2)/.exec(String(command || ''))
        const tag = m ? m[1] : `sup_${chatFinishers.size + 1}`
        return await new Promise((resolve) => {
          chatFinishers.set(tag, () =>
            resolve({
              ok: true,
              exitCode: 0,
              output: `[sa-worker] agent=codex (Codex, vendor=openai, mode=build, effort=low, model=gpt-6.3-astra)\n${tag} ok`
            })
          )
        })
      },
      diffStatReader: async () => ''
    })
    try {
      const sent = await supChat.sendMessage({ text: '运行两波次并走真实确认流', worktreeSelector: `path:${tmpDir}` })
      const tid = sent.threadId
      const getTh = () => supChat.getSnapshot(tid).activeThread
      // Wave 1 awaits confirmation via real handler -> approve via real confirmDispatch
      await waitFor(() => getTh()?.wavePipeline?.waves?.[0]?.status === 'awaiting_approval')
      const c1 = await supChat.confirmDispatch({ threadId: tid })
      assert.equal(c1.ok, true)
      await waitFor(() => chatFinishers.has('sup_w1'))
      assert.equal(getTh().wavePipeline.waves[0].status, 'running')

      // Complete Wave 1 -> Wave 2 (auto) hits real confirmation card -> reject via real rejectDispatch
      chatFinishers.get('sup_w1')()
      await waitFor(() => getTh()?.wavePipeline?.waves?.[1]?.status === 'awaiting_approval')
      const r2 = supChat.rejectDispatch({ threadId: tid, reason: 'user_declined_wave2' })
      assert.equal(r2.ok, true)
      assert.equal(getTh().wavePipeline.status, 'cancelled')
      assert.equal(chatFinishers.has('sup_w2'), false)
    } finally {
      supChat.stop()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
