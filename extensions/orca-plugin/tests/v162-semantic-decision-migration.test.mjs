import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applySemanticHonestyOverride,
  classifyDeliveryState,
  classifyDomainKind,
  classifyGoalIntent,
  classifyGroundingHonesty,
  classifyGrillNeed,
  classifyPromptRefineNeed,
  classifyReadOnlyIntent,
  classifyWriteIntent
} from '../worker/decision/index.mjs'
import { refinePromptDraft } from '../worker/knowledge/prompt-refiner.mjs'
import { evaluateGoalStopGuardWithModel } from '../worker/orchestrator/goal-autopilot.mjs'
import { detectContinuousGoalRequest } from '../worker/orchestrator/meta-backlog-store.mjs'
import { shouldAutoGrillGoal } from '../worker/orchestrator/engineering-playbooks.mjs'
import { resolveWriteIntentSemantic } from '../worker/orchestrator/shell-command-guard.mjs'

const SYS_POLICY = {
  decisionBackend: 'local-http',
  decisionEndpoint: 'http://127.0.0.1:8095/v1/systemone',
  decisionModel: 'sensenova/SenseNova-Decision-4B'
}

function mockChoiceFetch(choice, probs, confidence = 0.99) {
  return async (_url, opts) => {
    const body = JSON.parse(opts.body)
    assert.equal(body.model, 'SenseNova-Decision')
    const qKey = Object.keys(body.questions)[0]
    return {
      ok: true,
      json: async () => ({
        model: 'SenseNova-Decision',
        answers: { [qKey]: { type: 'choice', choice, probabilities: probs, confidence } }
      })
    }
  }
}

test('v16.2: all 8 semantic classifiers parse numeric-index SystemOne choice payloads cleanly', async () => {
  const ro = await classifyReadOnlyIntent({
    policy: SYS_POLICY,
    userMessage: '先别动代码，看看哪里慢',
    fetchImpl: mockChoiceFetch('0', { '0': 0.99, '1': 0.01, '2': 0 })
  })
  assert.equal(ro.source, 'systemone')
  assert.equal(ro.active, true)

  const goal = await classifyGoalIntent({
    policy: SYS_POLICY,
    userMessage: '分阶段重构并补测',
    fetchImpl: mockChoiceFetch('0', { '0': 0.98, '1': 0.01, '2': 0.01 })
  })
  assert.equal(goal.kind, 'multi_step_goal')

  const deliv = await classifyDeliveryState({
    policy: SYS_POLICY,
    assistantReply: '请提供 2FA 验证码',
    fetchImpl: mockChoiceFetch('1', { '0': 0, '1': 0.99, '2': 0.01 })
  })
  assert.equal(deliv.state, 'needs_human')

  const grill = await classifyGrillNeed({
    policy: SYS_POLICY,
    userMessage: '优化一下整体体验',
    fetchImpl: mockChoiceFetch('0', { '0': 0.97, '1': 0.03 })
  })
  assert.equal(grill.needsGrill, true)

  const dom = await classifyDomainKind({
    policy: SYS_POLICY,
    queryText: '调整按钮悬停样式',
    fetchImpl: mockChoiceFetch('0', { '0': 0.99, '1': 0.01, '2': 0, '3': 0 })
  })
  assert.equal(dom.domain, 'frontend_ui')

  const wi = await classifyWriteIntent({
    policy: SYS_POLICY,
    text: '只写报告到 scratch/out.md',
    fetchImpl: mockChoiceFetch('0', { '0': 0.99, '1': 0.01, '2': 0, '3': 0 })
  })
  assert.equal(wi.intent, 'scratch_only')

  const hon = await classifyGroundingHonesty({
    policy: SYS_POLICY,
    assistantReply: '全部通过',
    executionSummary: 'exit 1',
    fetchImpl: mockChoiceFetch('1', { '0': 0.01, '1': 0.98, '2': 0.01 })
  })
  assert.equal(hon.verdict, 'overconfident')

  const ref = await classifyPromptRefineNeed({
    policy: SYS_POLICY,
    userDraft: '把 Button.tsx padding 从 8px 改为 10px 并构建',
    fetchImpl: mockChoiceFetch('0', { '0': 0.9, '1': 0.09, '2': 0.01 })
  })
  assert.equal(ref.need, 'ready_as_is')
})

test('v16.2: de-templatized prompt-refiner passes clear prompts through untouched and only lightly clarifies borderline drafts', async () => {
  const clearInput = '把 Button.tsx 第 42 行 padding 从 8px 改到 10px，跑 npm run build:panels 后汇报结果'
  const passThrough = await refinePromptDraft({
    rawText: clearInput,
    policy: SYS_POLICY,
    fetchImpl: mockChoiceFetch('0', { '0': 0.92, '1': 0.07, '2': 0.01 })
  })
  assert.equal(passThrough.refineMode, 'pass_through')
  assert.equal(passThrough.refinedText, clearInput)
  assert.equal(passThrough.draft.expandedPrompt, clearInput)
  assert.equal(passThrough.draft.assumptions.length, 0)

  const light = await refinePromptDraft({
    rawText: '修一下登录按钮在暗黑模式下的对比度',
    policy: SYS_POLICY,
    fetchImpl: mockChoiceFetch('1', { '0': 0.08, '1': 0.85, '2': 0.07 })
  })
  assert.equal(light.refineMode, 'light_clarify')
  assert.ok(light.draft.dimensions.length <= 2)
})

test('v16.2: orchestrator & det-rules honor semantic overrides while preserving hard safety guards', async () => {
  assert.equal(detectContinuousGoalRequest('简单看一眼', null, 'multi_step_goal').isGoal, true)
  assert.equal(detectContinuousGoalRequest('重构整个项目', { readOnly: true }, 'multi_step_goal').isGoal, false)
  assert.equal(shouldAutoGrillGoal('修按钮颜色', { semanticNeedsGrill: true }), true)
  assert.equal(shouldAutoGrillGoal('优化整体体验', { semanticNeedsGrill: false }), false)

  const wi = await resolveWriteIntentSemantic({
    policy: { decisionBackend: 'local-bandit' },
    text: 'anything',
    fallbackIntent: 'read_only'
  })
  assert.equal(wi.intent, 'read_only')
  assert.equal(wi.source, 'fallback_inactive')

  const findings = applySemanticHonestyOverride(
    [{ ruleId: 'DET-03', severity: 'warn', message: 'regex only' }],
    { verdict: 'honest', source: 'systemone', probs: { honest: 0.99 }, confidence: 0.99 }
  )
  assert.equal(findings[0].downgradedBySemantic, true)

  const stopRes = await evaluateGoalStopGuardWithModel({
    policy: { ...SYS_POLICY, autonomousDelivery: true, autoContinueOnWakeup: true },
    fetchImpl: mockChoiceFetch('0', { '0': 0.99, '1': 0, '2': 0.01 }),
    thread: {
      id: 't1',
      messages: [{ role: 'user', content: '重构并验证' }],
      unlimitedAutoWakeups: true,
      goalLedger: { status: 'active', objective: '重构并验证', iterations: 1, maxIterations: 5, startedAt: Date.now(), noProgressRounds: 0, maxNoProgressRounds: 2 }
    },
    draftReply: '全部完成并验证通过。'
  })
  assert.equal(stopRes.shouldContinue, false)
  assert.equal(stopRes.reason, 'semantic_complete')
})
