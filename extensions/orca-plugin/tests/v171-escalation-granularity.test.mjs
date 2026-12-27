import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyEscalationNeed } from '../worker/decision/semantic-classifier.mjs'
import {
  countEmbeddedSubQuestions,
  evaluateAutonomousAskGuardAsync,
  MAX_ESCALATION_SUBQUESTIONS
} from '../worker/orchestrator/peer-review-loop.mjs'

test('v17.1 countEmbeddedSubQuestions detects circled numbers, numbered lists, and multi-question prompts', () => {
  assert.equal(MAX_ESCALATION_SUBQUESTIONS, 2)
  assert.equal(countEmbeddedSubQuestions('是否替换生产脚本？'), 1)
  assert.equal(countEmbeddedSubQuestions('① G10 规则？ ② 是否替换生产脚本？'), 2)
  assert.equal(countEmbeddedSubQuestions('① 规则A？ ② 规则B？ ③ 生产切换？'), 3)
  assert.equal(
    countEmbeddedSubQuestions('请拍板：\n1. 命名规范\n2. 报告措辞\n3. 阈值\n4. 切换生产'),
    4
  )
  assert.equal(countEmbeddedSubQuestions('改名吗？要补单测吗？要删旧日志吗？'), 3)
})

test('v17.1 evaluateAutonomousAskGuardAsync enforces <= 2 cap even on redlines and applies semantic allowlist', async () => {
  // 1. 7-question bundle containing a real redline MUST still be bounced for compression
  const bundled = {
    action: 'ask',
    question: '① G1 ② G2 ③ G3 ④ G4 ⑤ G5 ⑥ 替换生产软链 ⑦ 归档名称',
    options: ['按推荐默认继续', '暂停']
  }
  const capRes = await evaluateAutonomousAskGuardAsync({
    parsed: bundled,
    policy: { autonomousDelivery: true },
    runningJobsCount: 0,
    askGuardRetries: 0,
    classifierImpl: async () => ({ verdict: 'human_redline', confidence: 0.99 })
  })
  assert.equal(capRes.intercept, true)
  assert.equal(capRes.reason, 'escalation_cap_exceeded')
  assert.equal(capRes.subQuestionCount, 7)

  // 2. Single routine policy question classified as auto_decide_default -> suppressed
  const routineRes = await evaluateAutonomousAskGuardAsync({
    parsed: { action: 'ask', question: 'G10 统计口径是否采用「三次全报」默认规则？', options: ['采用', '调整'] },
    policy: { autonomousDelivery: true },
    runningJobsCount: 0,
    askGuardRetries: 0,
    classifierImpl: async () => ({ verdict: 'auto_decide_default', source: 'systemone', confidence: 0.93 })
  })
  assert.equal(routineRes.intercept, true)
  assert.equal(routineRes.reason, 'semantic_auto_decide')

  // 3. Question needing more probing -> suppressed
  const probeRes = await evaluateAutonomousAskGuardAsync({
    parsed: { action: 'ask', question: '要不要换离线 wheel 方案？', options: ['换', '不换'] },
    policy: { autonomousDelivery: true },
    runningJobsCount: 0,
    askGuardRetries: 0,
    classifierImpl: async () => ({ verdict: 'wait_for_evidence', source: 'systemone', confidence: 0.88 })
  })
  assert.equal(probeRes.intercept, true)
  assert.equal(probeRes.reason, 'semantic_wait_for_evidence')

  // 4. Genuine redline (<= 2 items) passes through cleanly
  const redlineRes = await evaluateAutonomousAskGuardAsync({
    parsed: { action: 'ask', question: '是否正式替换生产 fleet-vault-sync.sh？', options: ['暂不替换（推荐）', '立即替换'] },
    policy: { autonomousDelivery: true },
    runningJobsCount: 0,
    askGuardRetries: 0,
    classifierImpl: async () => ({ verdict: 'human_redline', source: 'systemone', confidence: 0.96 })
  })
  assert.equal(redlineRes.intercept, false)
  assert.equal(redlineRes.semantic.verdict, 'human_redline')

  // 5. Offline SystemOne fails open (unknown) so agent never deadlocks
  const offlineRes = await evaluateAutonomousAskGuardAsync({
    parsed: { action: 'ask', question: '某个无法本地确认的新问题？', options: ['选项 A', '选项 B'] },
    policy: { autonomousDelivery: true },
    runningJobsCount: 0,
    askGuardRetries: 0,
    classifierImpl: async () => ({ verdict: 'unknown', source: 'fallback_inactive', confidence: null })
  })
  assert.equal(offlineRes.intercept, false)
})

test('v17.1 classifyEscalationNeed maps SystemOne 3-class choice and falls back cleanly', async () => {
  const res = await classifyEscalationNeed({
    policy: { decisionBackend: 'local-http', decisionEndpoint: 'http://127.0.0.1:8095/v1/systemone' },
    question: '是否先按默认命名创建报告草稿？',
    options: ['按默认命名', '自定义命名'],
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        answers: {
          escalation_need: {
            choice: '0',
            probabilities: { 0: 0.91, 1: 0.06, 2: 0.03 },
            confidence: 0.91
          }
        }
      })
    })
  })
  assert.equal(res.verdict, 'auto_decide_default')
  assert.equal(res.source, 'systemone')
})
