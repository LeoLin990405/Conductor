import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { evaluateAutonomousAskGuard } from '../worker/orchestrator/peer-review-loop.mjs'
import { buildFreehandSystemPrompt } from '../worker/orchestrator/freehand-protocol.mjs'
import {
  autoSeedGoalBacklog,
  isMetaBacklogExhausted,
  loadMetaBacklog,
  saveMetaBacklog
} from '../worker/orchestrator/meta-backlog-store.mjs'
import { harvestCompletionBatch } from '../worker/orchestrator/sq-cq-loop.mjs'
import { getSubagentToolHint } from '../worker/runtime/vendor-capability-matrix.mjs'

test('v16.4 Batch-Before-Ask holds scope/cutover questions while probe jobs run and allows them only after drain', () => {
  const cutoverAskDuringProbe = {
    action: 'ask',
    question: '0.8.7 完整重建与切换，授权到哪一步？（安装源取证仍在跑）',
    options: ['批准只构建+冒烟', '批准全流程直接替换 S1 软链'],
    context: '安装源取证仍在运行中'
  }

  // While a sibling job is still running, bare "授权" or "软链" inside options MUST NOT bypass Batch-Before-Ask
  const during = evaluateAutonomousAskGuard({
    parsed: cutoverAskDuringProbe,
    policy: { autonomousDelivery: true },
    runningJobsCount: 1,
    askGuardRetries: 0
  })
  assert.equal(during.intercept, true)
  assert.equal(during.reason, 'in_flight_siblings')
  assert.match(during.nudgeMessage, /Batch-Before-Ask/)

  // Once all in-flight jobs finish, irreversible symlink cutover passes through
  const after = evaluateAutonomousAskGuard({
    parsed: cutoverAskDuringProbe,
    policy: { autonomousDelivery: true },
    runningJobsCount: 0,
    askGuardRetries: 0
  })
  assert.equal(after.intercept, false)
  assert.equal(after.reason, 'critical_human_blocker')

  // Low-risk reversible engineering choices are suppressed under autonomousDelivery
  for (const q of [
    '报告有 5 处措辞需改，是否现在派 worker 修改？',
    '只读复核已过但有 1 条 P2 缺口，要不要补 P2 再合并？',
    '是否新建独立测试 venv 跑 Stage 1B 扩展包？'
  ]) {
    const res = evaluateAutonomousAskGuard({
      parsed: { action: 'ask', question: q, options: ['继续', '暂停'] },
      policy: { autonomousDelivery: true },
      runningJobsCount: 0,
      askGuardRetries: 0
    })
    assert.equal(res.intercept, true, `expected suppression for: ${q}`)
    assert.equal(res.reason, 'routine_delivery_workflow')
  }

  // System prompt advertises Batch-Before-Ask explicitly
  const sysPrompt = buildFreehandSystemPrompt({ worktreeName: 'demo', worktreePath: '/tmp/demo' })
  assert.match(sysPrompt, /Batch-Before-Ask/)
})

test('v16.4 stale exhausted metaBacklog retires cleanly and CQ caps iteration at maxIterations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-v164-mb-'))
  try {
    const t0 = 1_750_000_000_000
    const stale = {
      schemaVersion: 1,
      goalId: 'goal_old',
      objective: 'Old exhausted goal',
      status: 'active',
      metaEpoch: 69,
      mainHead: 'aaa',
      createdAt: t0,
      updatedAt: t0,
      iteration: 66,
      maxIterations: 24,
      maxWallClockMs: 4 * 60 * 60 * 1000,
      quotaFloorPct: 15,
      oracles: [],
      chunks: [{ id: 'chunk-1', title: 'Old chunk', role: 'implement', mode: 'build', status: 'pending' }]
    }
    saveMetaBacklog(dir, stale, { nowMs: t0, force: true })
    assert.equal(isMetaBacklogExhausted(stale, t0 + 1000), true)

    // CQ must NOT climb 66/24 -> 67/24
    const cq = harvestCompletionBatch({ backlog: stale, completions: [], nowMs: t0 + 2000 })
    assert.equal(cq.action, 'halt_circuit_breaker')
    assert.equal(cq.reason, 'max_iterations_reached')
    assert.equal(stale.iteration, 66)

    // Read-only follow-up retires exhausted backlog instead of keeping it latched active
    const thread = {}
    const roRes = autoSeedGoalBacklog({
      thread,
      userText: '读取 plan.md',
      scratchDir: dir,
      semanticGoalKind: 'read_only_task',
      nowMs: t0 + 3000
    })
    assert.equal(roRes.retired, true)
    assert.equal(roRes.reason, 'retired_exhausted_backlog')
    assert.equal(loadMetaBacklog(dir).status, 'failed')

    // New multi-step goal cleanly replaces a stale exhausted backlog with iteration 0
    saveMetaBacklog(dir, { ...stale, status: 'active', iteration: 24 }, { nowMs: t0 + 4000, force: true })
    const seeded = autoSeedGoalBacklog({
      thread,
      userText: '持续迭代实现并验证新模块：\n1. 设计接口\n2. 实现并跑通测试',
      scratchDir: dir,
      semanticGoalKind: 'multi_step_goal',
      nowMs: t0 + 5000
    })
    assert.equal(seeded.seeded, true)
    assert.equal(seeded.backlog.status, 'active')
    assert.equal(seeded.backlog.iteration, 0)
    assert.notEqual(seeded.backlog.goalId, 'goal_old')

    // Normal CQ iteration still caps cleanly at maxIterations (24, never 25)
    const active = { ...stale, goalId: 'goal_cap', status: 'active', iteration: 23, maxIterations: 24 }
    harvestCompletionBatch({ backlog: active, completions: [], nowMs: t0 + 6000 })
    assert.equal(active.iteration, 24)
    harvestCompletionBatch({ backlog: active, completions: [], nowMs: t0 + 7000 })
    assert.equal(active.iteration, 24)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v16.4 Antigravity subagent hint names real native invoke_subagent / run_workflow tools', () => {
  const hint = getSubagentToolHint('antigravity')
  assert.match(hint, /invoke_subagent/)
  assert.match(hint, /TypeName:\s*"research"/)
  assert.match(hint, /run_workflow/)
  assert.match(hint, /manage_subagents/)
})
