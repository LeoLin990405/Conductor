/**
 * tests/v197-swarm-plan-gate.test.mjs
 *
 * Verifies the Hybrid Claude Plan-First × AGY Swarm Card Concurrency Gate:
 *   1. `shouldHoldPlanForConfirmation`:
 *      - `'auto'` never holds
 *      - `'always'` always holds
 *      - `'smart'` holds on >=3 parallel Wave 1 workers, >=2 waves, or high-risk mutating paths,
 *        and auto-runs small low-risk single-wave plans
 *   2. `validatePlanConfirmationToken` rejects missing, expired, or sha256-mismatched approvals
 *   3. `handlePlannerJobCompletion` pauses at `plan_awaiting_confirm`, attaches `thread.pendingSwarmPlan`,
 *      emits `plan.awaiting_confirm`, and launches Wave 1 deterministically once `skipConfirmGate: true`
 *      is called (zero duplicate compile logic).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildSwarmPlanCardPayload,
  handlePlannerJobCompletion,
  normalizeSwarmPlanConfirmPolicy,
  shouldHoldPlanForConfirmation,
  validatePlanConfirmationToken
} from '../worker/orchestrator/index.mjs'

function makePlan({ waves }) {
  return {
    version: 1,
    planId: 'plan_v197_test',
    title: '重构鉴权与并发调度',
    goal: '并行完成三切片重构并独立跨厂复核',
    waves
  }
}

const SMALL_LOW_RISK_PLAN = makePlan({
  waves: [
    {
      id: 'wave_1',
      label: '小改动切片',
      wakeupPolicy: 'barrier',
      advanceMode: 'auto',
      workers: [
        { id: 'w1', label: '修改工具函数', role: 'implement', mode: 'build', effort: 'medium', agent: 'auto', ownedPaths: ['src/utils/date.ts'] }
      ]
    }
  ]
})

const SWARM_3_WORKERS_PLAN = makePlan({
  waves: [
    {
      id: 'wave_1',
      label: '并行三切片',
      wakeupPolicy: 'barrier',
      advanceMode: 'auto',
      workers: [
        { id: 'w1', label: '切片 A', role: 'implement', mode: 'build', effort: 'high', agent: 'auto', ownedPaths: ['src/a.ts'] },
        { id: 'w2', label: '切片 B', role: 'implement', mode: 'build', effort: 'high', agent: 'auto', ownedPaths: ['src/b.ts'] },
        { id: 'w3', label: '切片 C', role: 'research', mode: 'plan', effort: 'medium', agent: 'auto', ownedPaths: ['src/c.ts'] }
      ]
    }
  ]
})

const HIGH_RISK_PLAN = makePlan({
  waves: [
    {
      id: 'wave_1',
      label: '数据库迁移',
      wakeupPolicy: 'barrier',
      advanceMode: 'auto',
      workers: [
        { id: 'w1', label: '迁移脚本', role: 'implement', mode: 'build', effort: 'high', agent: 'auto', ownedPaths: ['migrations/042_add_idx.sql'] }
      ]
    }
  ]
})

const MULTI_WAVE_PLAN = makePlan({
  waves: [
    {
      id: 'wave_1',
      label: '实现',
      wakeupPolicy: 'barrier',
      advanceMode: 'auto',
      workers: [
        { id: 'w1', label: '实现切片', role: 'implement', mode: 'build', effort: 'high', agent: 'auto', ownedPaths: ['src/feature.ts'] }
      ]
    },
    {
      id: 'wave_2',
      label: '跨厂复核',
      wakeupPolicy: 'barrier',
      advanceMode: 'auto',
      workers: [
        { id: 'w2', label: '独立审阅', role: 'review', mode: 'plan', effort: 'high', agent: 'auto', ownedPaths: [] }
      ]
    }
  ]
})

test('v19.7: shouldHoldPlanForConfirmation enforces smart / always / auto policies', () => {
  assert.equal(normalizeSwarmPlanConfirmPolicy(''), 'smart')
  assert.equal(normalizeSwarmPlanConfirmPolicy('ALWAYS'), 'always')
  assert.equal(normalizeSwarmPlanConfirmPolicy('auto'), 'auto')
  assert.equal(normalizeSwarmPlanConfirmPolicy('unknown'), 'smart')

  assert.equal(shouldHoldPlanForConfirmation(SMALL_LOW_RISK_PLAN, { policy: 'smart' }).hold, false)
  assert.equal(shouldHoldPlanForConfirmation(SMALL_LOW_RISK_PLAN, { policy: 'always' }).hold, true)
  assert.equal(shouldHoldPlanForConfirmation(SWARM_3_WORKERS_PLAN, { policy: 'auto' }).hold, false)

  const swarmGate = shouldHoldPlanForConfirmation(SWARM_3_WORKERS_PLAN, { policy: 'smart' })
  assert.equal(swarmGate.hold, true)
  assert.match(swarmGate.reason, /parallel_swarm:3/)

  const riskGate = shouldHoldPlanForConfirmation(HIGH_RISK_PLAN, { policy: 'smart' })
  assert.equal(riskGate.hold, true)
  assert.match(riskGate.reason, /high_risk_paths/)

  const multiWaveGate = shouldHoldPlanForConfirmation(MULTI_WAVE_PLAN, { policy: 'smart' })
  assert.equal(multiWaveGate.hold, true)
  assert.match(multiWaveGate.reason, /multi_wave:2/)
})

test('v19.7: validatePlanConfirmationToken enforces planId and sha256 freshness', () => {
  const card = buildSwarmPlanCardPayload({
    session: { planId: 'plan_1', plannerVendor: 'anthropic', planReview: true, goal: 'demo' },
    normalizedPlan: SWARM_3_WORKERS_PLAN,
    planSha256: 'abc123',
    holdReason: 'parallel_swarm:3'
  })
  assert.equal(card.status, 'awaiting_confirm')
  assert.equal(card.totalWorkers, 3)
  assert.equal(card.waves[0].workers[0].worktreeIso, true)
  assert.equal(card.waves[0].workers[2].worktreeIso, false)

  assert.equal(validatePlanConfirmationToken(card, { planId: 'plan_1', planSha256: 'abc123' }).ok, true)
  assert.equal(validatePlanConfirmationToken(card, { planId: 'plan_old', planSha256: 'abc123' }).ok, false)
  assert.equal(validatePlanConfirmationToken(card, { planId: 'plan_1', planSha256: 'wrong' }).ok, false)
  assert.equal(validatePlanConfirmationToken({ ...card, status: 'executing' }, { planId: 'plan_1', planSha256: 'abc123' }).ok, false)
})

test('v19.7: handlePlannerJobCompletion holds at awaiting_confirm then launches Wave 1 after approval', async () => {
  const events = []
  let dispatchedWave = null
  const liveThread = {
    id: 'th_v197',
    messages: [],
    activePlanSession: {
      planId: 'plan_v197_test',
      title: MULTI_WAVE_PLAN.title,
      goal: MULTI_WAVE_PLAN.goal,
      status: 'active',
      phase: 'reviewing',
      activeJobId: 'job_rev_1',
      planReview: true,
      plannerVendor: 'anthropic',
      planSha256: 'deadbeef',
      normalizedPlan: MULTI_WAVE_PLAN
    }
  }

  // Step 1: Cross-vendor review approves -> smart gate pauses before Wave 1
  const holdRes = await handlePlannerJobCompletion({
    liveThread,
    job: { id: 'job_rev_1', turnId: 'turn_1' },
    res: { ok: true },
    outputText: 'APPROVE\n无 P0/P1 问题。',
    worktreeInfo: { path: '/tmp/demo', displayName: 'demo' },
    confirmPolicy: 'smart',
    dispatchAutoWaveFn: async (args) => {
      dispatchedWave = args
      return { ok: true, dispatched: true }
    },
    recordThreadEvent: (_tid, ev) => events.push(ev),
    persistAndNotify: () => {}
  })
  assert.equal(holdRes.handled, true)
  assert.equal(holdRes.action, 'plan_awaiting_confirm')
  assert.equal(dispatchedWave, null, 'Wave 1 must NOT dispatch before user confirms')
  assert.equal(liveThread.pendingSwarmPlan.status, 'awaiting_confirm')
  assert.equal(liveThread.activePlanSession.status, 'awaiting_plan_confirm')
  assert.ok(events.some((e) => e.type === 'plan.awaiting_confirm'))

  // Step 2: User approves -> compiles & launches Wave 1 immediately
  const launchRes = await handlePlannerJobCompletion({
    liveThread,
    job: { id: 'job_rev_1', turnId: null, planConfirmedByUser: true },
    res: { ok: true },
    outputText: '',
    worktreeInfo: { path: '/tmp/demo', displayName: 'demo' },
    skipConfirmGate: true,
    dispatchAutoWaveFn: async (args) => {
      dispatchedWave = args
      return { ok: true, dispatched: true }
    },
    setThreads: () => {},
    getThreads: () => [liveThread],
    recordThreadEvent: (_tid, ev) => events.push(ev),
    persistAndNotify: () => {}
  })
  assert.equal(launchRes.handled, true)
  assert.equal(launchRes.action, 'wave1_auto_dispatched')
  assert.ok(dispatchedWave, 'Wave 1 must launch after user approval')
  assert.equal(liveThread.pendingSwarmPlan.status, 'executing')
  assert.ok(liveThread.pendingSwarmPlan.pipelineId)
  assert.ok(events.some((e) => e.type === 'plan.compiled'))
})

test('v19.8: local SystemOne Decision Model drives review verdict and non-redline plan gate with deterministic fallback', async () => {
  const { classifyReviewVerdict, classifySwarmPlanGate } = await import('../worker/decision/semantic-classifier.mjs')
  const policy = { decisionBackend: 'systemone', decisionEndpoint: 'http://127.0.0.1:8095/v1/systemone', decisionModel: 'sensenova-decision-4b' }

  const mockFetch = (choiceId, prob = 0.98) => async () => ({
    ok: true,
    json: async () => ({
      answers: {
        review_verdict: { choice: choiceId, probabilities: { [choiceId]: prob } },
        swarm_plan_gate: { choice: choiceId, probabilities: { [choiceId]: prob } }
      }
    })
  })

  const rev = await classifyReviewVerdict({
    policy,
    reviewText: '整体良好，无阻塞问题',
    fallbackVerdict: 'REQUEST_CHANGES',
    fetchImpl: mockFetch('APPROVE_WITH_NITS', 0.99)
  })
  assert.equal(rev.source, 'systemone')
  assert.equal(rev.verdict, 'APPROVE_WITH_NITS')

  const gate = await classifySwarmPlanGate({
    policy,
    plan: SMALL_LOW_RISK_PLAN,
    fallbackHold: false,
    fetchImpl: mockFetch('hold_for_confirm', 0.95)
  })
  assert.equal(gate.source, 'systemone')
  assert.equal(gate.decision, 'hold_for_confirm')

  // Offline / error falls back deterministically
  const offline = await classifySwarmPlanGate({
    policy,
    plan: SWARM_3_WORKERS_PLAN,
    fallbackHold: true,
    fetchImpl: async () => { throw new Error('ECONNREFUSED') }
  })
  assert.equal(offline.source, 'fallback_error')
  assert.equal(offline.decision, 'hold_for_confirm')
})
