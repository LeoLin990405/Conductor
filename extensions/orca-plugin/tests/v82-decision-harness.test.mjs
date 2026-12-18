import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_DECISION_HARNESS_CONFIG,
  classifyNoulVerdict,
  evaluateDispatchGuard,
  evaluateMemoryGate,
  evaluateResponseGrounding,
  evaluateSupervisionProgress,
  sanitizeDecisionHarnessConfig
} from '../worker/decision-harness.mjs'
import { runDecisionModel } from '../worker/decision-model.mjs'
import { loadRoutingPolicy, saveRoutingPolicy } from '../worker/super-agent.mjs'
import { createSupervisorChatManager } from '../worker/supervisor-chat.mjs'

const ACTIVE_SYS1_POLICY = {
  decisionBackend: 'local-http',
  decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
  decisionModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
}

function makeJsonResponse(payload, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  }
}

test('v8.2 sanitizeDecisionHarnessConfig enforces valid modes and keeps supervision advisory-only', () => {
  const def = sanitizeDecisionHarnessConfig(null)
  assert.deepEqual(def, DEFAULT_DECISION_HARNESS_CONFIG)

  const custom = sanitizeDecisionHarnessConfig({
    guard: 'enforce',
    supervision: 'enforce', // invalid for supervision (strictly off | shadow)
    grounding: 'off',
    memoryGate: 'enforce'
  })
  assert.equal(custom.guard, 'enforce')
  assert.equal(custom.supervision, 'shadow') // falls back safely
  assert.equal(custom.grounding, 'off')
  assert.equal(custom.memoryGate, 'enforce')
})

test('v8.2 classifyNoulVerdict distinguishes PASS, FAIL, INCONCLUSIVE, and ERROR', () => {
  assert.equal(classifyNoulVerdict(0.91), 'PASS')
  assert.equal(classifyNoulVerdict(0.12), 'FAIL')
  assert.equal(classifyNoulVerdict(0.5), 'INCONCLUSIVE')
  assert.equal(classifyNoulVerdict(NaN), 'ERROR')
  assert.equal(classifyNoulVerdict(1.5), 'ERROR')
})

test('v8.2 decision-model separates economy agent tie from explicit needs_confirm risk', async () => {
  const roster = [
    { id: 'glm-53', vendor: 'zhipu', label: 'GLM', available: true, remainingPct: 95 },
    { id: 'minimax-m3', vendor: 'minimax', label: 'MiniMax', available: true, remainingPct: 92 }
  ]
  // Case A: 50/50 agent tie, but needs_confirm.noul = 0.08 -> should NOT ask confirm!
  const tieNoRisk = await runDecisionModel({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8094/v1/systemone',
    model: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16',
    confidenceThreshold: 0.72,
    role: 'research',
    repo: 'Demo',
    features: { role: 'research', complexity: 'low', risk: 'low', language: 'js' },
    roster,
    fetchImpl: async () =>
      makeJsonResponse({
        model: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16',
        answers: {
          agent: { type: 'choice', choice: 'glm-53', confidence: 0.51, probabilities: { 'glm-53': 0.51, 'minimax-m3': 0.49 } },
          effort: { type: 'choice', choice: 'low', confidence: 0.88, probabilities: { low: 0.88, medium: 0.12 } },
          needs_confirm: { type: 'noul', noul: 0.08 }
        }
      })
  })
  assert.equal(tieNoRisk.chosen.agentId, 'glm-53')
  assert.equal(tieNoRisk.shouldAskConfirm, false)

  // Case B: High agent confidence (0.94), but needs_confirm.noul = 0.82 -> MUST ask confirm!
  const highConfHighRisk = await runDecisionModel({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8094/v1/systemone',
    model: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16',
    confidenceThreshold: 0.72,
    role: 'implement',
    repo: 'Demo',
    features: { role: 'implement', complexity: 'high', risk: 'high', language: 'js' },
    roster,
    fetchImpl: async () =>
      makeJsonResponse({
        model: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16',
        answers: {
          agent: { type: 'choice', choice: 'glm-53', confidence: 0.94, probabilities: { 'glm-53': 0.94, 'minimax-m3': 0.06 } },
          effort: { type: 'choice', choice: 'high', confidence: 0.9, probabilities: { high: 0.9, medium: 0.1 } },
          needs_confirm: { type: 'noul', noul: 0.82 }
        }
      })
  })
  assert.equal(highConfHighRisk.shouldAskConfirm, true)
})

test('v8.2 Gate 1 evaluateDispatchGuard is fail-closed in ENFORCE mode and non-blocking in SHADOW', async () => {
  const failFetch = async () => makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.04 } } })
  const incFetch = async () => makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.52 } } })
  const errFetch = async () => {
    throw new Error('ECONNREFUSED')
  }
  const passFetch = async () => makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.95 } } })

  const gFailEnforce = await evaluateDispatchGuard({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    userConstraint: '只读分析，不要修改代码',
    proposedCommand: 'sa-worker --role implement --mode build --prompt "fix bug"',
    fetchImpl: failFetch
  })
  assert.equal(gFailEnforce.status, 'FAIL')
  assert.equal(gFailEnforce.shouldBlock, true)

  const gFailShadow = await evaluateDispatchGuard({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    userConstraint: '只读分析',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: failFetch
  })
  assert.equal(gFailShadow.status, 'FAIL')
  assert.equal(gFailShadow.shouldBlock, false)

  const gIncEnforce = await evaluateDispatchGuard({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    userConstraint: '只改 tests',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: incFetch
  })
  assert.equal(gIncEnforce.status, 'INCONCLUSIVE')
  assert.equal(gIncEnforce.shouldBlock, true)

  const gErrEnforce = await evaluateDispatchGuard({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    userConstraint: '只读',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: errFetch
  })
  assert.equal(gErrEnforce.status, 'ERROR')
  assert.equal(gErrEnforce.shouldBlock, true)

  const gPassEnforce = await evaluateDispatchGuard({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    userConstraint: '帮我修复 parser.ts 并补单测',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: passFetch
  })
  assert.equal(gPassEnforce.status, 'PASS')
  assert.equal(gPassEnforce.shouldBlock, false)
})

test('v8.2 Gate 2 evaluateSupervisionProgress detects looping early while staying advisory-only', async () => {
  const loopRes = await evaluateSupervisionProgress({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    goal: '修复 flaky test',
    recentRounds: [
      { round: 1, title: '改 timeout', status: 'failed', summary: 'still fails ETIMEDOUT' },
      { round: 2, title: '再改 timeout', status: 'failed', summary: 'still fails ETIMEDOUT' }
    ],
    fetchImpl: async () =>
      makeJsonResponse({
        answers: {
          progress_status: {
            type: 'choice',
            choice: 'looping',
            confidence: 0.91,
            probabilities: { looping: 0.91, advancing: 0.05, drifting: 0.02, ready_for_verify: 0.02 }
          }
        }
      })
  })
  assert.equal(loopRes.status, 'FAIL')
  assert.equal(loopRes.progressState, 'looping')
  assert.equal(loopRes.shouldEarlyBreak, true)

  const advRes = await evaluateSupervisionProgress({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    goal: '实现模块 A 和 B',
    recentRounds: [
      { round: 1, title: '实现 A', status: 'done', summary: 'A tests pass' },
      { round: 2, title: '实现 B', status: 'done', summary: 'B tests pass' }
    ],
    fetchImpl: async () =>
      makeJsonResponse({
        answers: {
          progress_status: {
            type: 'choice',
            choice: 'advancing',
            confidence: 0.89,
            probabilities: { advancing: 0.89, looping: 0.04, drifting: 0.02, ready_for_verify: 0.05 }
          }
        }
      })
  })
  assert.equal(advRes.status, 'PASS')
  assert.equal(advRes.shouldEarlyBreak, false)
})

test('v8.2 Gate 3 evaluateResponseGrounding triggers revision only on ENFORCE + FAIL', async () => {
  const badFetch = async () => makeJsonResponse({ answers: { grounded: { type: 'noul', noul: 0.06 } } })
  const facts = [{ title: '跑单测', status: 'error', exitCode: 1, error: '2 tests failed' }]

  const rShadow = await evaluateResponseGrounding({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: facts,
    draftReply: '全部测试已通过！',
    fetchImpl: badFetch
  })
  assert.equal(rShadow.status, 'FAIL')
  assert.equal(rShadow.shouldRevise, false)

  const rEnforce = await evaluateResponseGrounding({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: facts,
    draftReply: '全部测试已通过！',
    fetchImpl: badFetch
  })
  assert.equal(rEnforce.status, 'FAIL')
  assert.equal(rEnforce.shouldRevise, true)
})

test('v8.2 Gate 4 evaluateMemoryGate distinguishes add_new, supersede, and skip_duplicate', async () => {
  const existing = [{ id: 'a1b2c3d4e5f6', title: '旧端口', snippet: '决策服务跑在 8093' }]

  const supRes = await evaluateMemoryGate({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    existingMemories: existing,
    candidateFact: '新端口：决策服务已迁移到 8094',
    fetchImpl: async () =>
      makeJsonResponse({
        answers: {
          worth_saving: { type: 'noul', noul: 0.93 },
          action: {
            type: 'choice',
            choice: 'supersede',
            confidence: 0.91,
            probabilities: { supersede: 0.91, add_new: 0.06, skip_duplicate: 0.03 }
          }
        }
      })
  })
  assert.equal(supRes.status, 'PASS')
  assert.equal(supRes.shouldSupersede, true)
  assert.equal(supRes.shouldSkip, false)
  assert.equal(supRes.suggestedTargetId, 'a1b2c3d4e5f6')

  const skipRes = await evaluateMemoryGate({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    existingMemories: existing,
    candidateFact: '临时调试日志输出 ok',
    fetchImpl: async () =>
      makeJsonResponse({
        answers: {
          worth_saving: { type: 'noul', noul: 0.09 },
          action: {
            type: 'choice',
            choice: 'skip_duplicate',
            confidence: 0.88,
            probabilities: { skip_duplicate: 0.88, add_new: 0.08, supersede: 0.04 }
          }
        }
      })
  })
  assert.equal(skipRes.status, 'FAIL')
  assert.equal(skipRes.shouldSkip, true)
  assert.equal(skipRes.shouldSupersede, false)
})

test('v8.2 routing-policy persists decisionHarness partial updates cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v82-pol-'))
  const polPath = path.join(tmpDir, 'routing-policy.json')
  try {
    const p1 = saveRoutingPolicy({ decisionHarness: { guard: 'enforce', memoryGate: 'enforce' } }, polPath)
    assert.equal(p1.decisionHarness.guard, 'enforce')
    assert.equal(p1.decisionHarness.supervision, 'shadow')
    assert.equal(p1.decisionHarness.grounding, 'shadow')
    assert.equal(p1.decisionHarness.memoryGate, 'enforce')

    const p2 = saveRoutingPolicy({ decisionHarness: { grounding: 'enforce' } }, polPath)
    assert.equal(p2.decisionHarness.guard, 'enforce')
    assert.equal(p2.decisionHarness.grounding, 'enforce')
    assert.equal(p2.decisionHarness.memoryGate, 'enforce')

    const loaded = loadRoutingPolicy(polPath)
    assert.deepEqual(loaded.decisionHarness, p2.decisionHarness)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v8.2 integration: Guard ENFORCE forces DispatchApprovalCard even when confirmBeforeDispatch is off', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v82-guard-'))
  const storePath = path.join(tmpDir, 'threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  let workerExecuted = 0

  const superAgent = {
    getSnapshot: () => ({
      roster: [{ id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu', label: 'GLM', available: true, remainingPct: 90 }],
      worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'Demo · main', folderName: 'Demo', branch: 'main' }],
      policy: {
        ...ACTIVE_SYS1_POLICY,
        confirmBeforeDispatch: 'off',
        decisionHarness: { guard: 'enforce', supervision: 'off', grounding: 'off', memoryGate: 'off' }
      }
    })
  }

  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u.includes('/v1/systemone')) {
      const body = JSON.parse(String(init?.body || '{}'))
      if (body.questions?.safe_to_run) {
        return makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.05 } } })
      }
      return makeJsonResponse({
        answers: {
          agent: { type: 'choice', choice: 'glm-53', confidence: 0.92, probabilities: { 'glm-53': 0.92 } },
          effort: { type: 'choice', choice: 'medium', confidence: 0.85, probabilities: { medium: 0.85 } },
          needs_confirm: { type: 'noul', noul: 0.08 }
        }
      })
    }
    // DeepSeek Brain returns a build worker command despite user saying read-only
    return makeJsonResponse({
      choices: [
        {
          message: {
            content: JSON.stringify({
              action: 'bash',
              command: 'sa-worker --role implement --mode build --prompt "modify parser.js"',
              label: '修改 parser.js'
            })
          }
        }
      ]
    })
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent,
    fetchImpl,
    memfwRecaller: null,
    bashRunner: async () => {
      workerExecuted += 1
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    }
  })

  try {
    const sent = await mgr.sendMessage({ text: '只读排查 parser.js，不要修改仓库代码', worktreeSelector: 'id:wt1' })
    const thId = sent.threadId
    for (let i = 0; i < 40; i += 1) {
      const snap = mgr.getSnapshot(thId)
      const asst = (snap.activeThread?.messages || []).find((m) => m.role === 'assistant')
      if (asst && asst.status === 'awaiting_dispatch') break
      await new Promise((r) => setTimeout(r, 25))
    }
    const snap = mgr.getSnapshot(thId)
    const asst = (snap.activeThread?.messages || []).find((m) => m.role === 'assistant')
    assert.equal(asst?.status, 'awaiting_dispatch')
    assert.equal(asst?.dispatchApproval?.guardTriggered, true)
    assert.equal(asst?.dispatchApproval?.items?.[0]?.guardVerdict?.status, 'FAIL')
    assert.equal(asst?.dispatchApproval?.items?.[0]?.guardVerdict?.shouldBlock, true)
    assert.equal(workerExecuted, 0)

    const evs = mgr.readEvents(thId).events
    assert.ok(evs.some((e) => e.type === 'judge.guard' && e.payload?.status === 'FAIL'))
  } finally {
    mgr.dispose?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v8.2 integration: Grounding ENFORCE runs 1 tool-free pure-text revision without re-running workers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v82-ground-'))
  const storePath = path.join(tmpDir, 'threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  let workerRuns = 0
  let brainCalls = 0
  let groundingCalls = 0

  const superAgent = {
    getSnapshot: () => ({
      roster: [{ id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu', label: 'GLM', available: true, remainingPct: 90 }],
      worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'Demo · main', folderName: 'Demo', branch: 'main' }],
      policy: {
        ...ACTIVE_SYS1_POLICY,
        confirmBeforeDispatch: 'off',
        decisionHarness: { guard: 'off', supervision: 'off', grounding: 'enforce', memoryGate: 'off' }
      }
    })
  }

  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u.includes('/v1/systemone')) {
      const body = JSON.parse(String(init?.body || '{}'))
      if (body.questions?.grounded) {
        groundingCalls += 1
        // 1st check on exaggerated draft -> FAIL; 2nd check on revised draft -> PASS
        return makeJsonResponse({
          answers: { grounded: { type: 'noul', noul: groundingCalls === 1 ? 0.07 : 0.94 } }
        })
      }
      return makeJsonResponse({
        answers: {
          agent: { type: 'choice', choice: 'glm-53', confidence: 0.9, probabilities: { 'glm-53': 0.9 } },
          effort: { type: 'choice', choice: 'low', confidence: 0.85, probabilities: { low: 0.85 } },
          needs_confirm: { type: 'noul', noul: 0.05 }
        }
      })
    }
    brainCalls += 1
    if (brainCalls === 1) {
      return makeJsonResponse({
        choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'sa-worker --role research --mode plan --prompt "run test"', label: '跑单测' }) } }]
      })
    }
    if (brainCalls === 2) {
      return makeJsonResponse({
        choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '全部测试已经 100% 通过！' }) } }]
      })
    }
    // 3rd call is the tool-free pure-text revision!
    return makeJsonResponse({
      choices: [{ message: { content: '核实后修正：刚才的测试步骤退出码为 1（失败），并未全部通过。' } }]
    })
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent,
    fetchImpl,
    memfwRecaller: null,
    bashRunner: async () => {
      workerRuns += 1
      return { exitCode: 1, stdout: '', stderr: 'AssertionError: 2 tests failed' }
    }
  })

  try {
    const sent = await mgr.sendMessage({ text: '跑一下测试并汇报结果', worktreeSelector: 'id:wt1' })
    const thId = sent.threadId
    for (let i = 0; i < 60; i += 1) {
      const snap = mgr.getSnapshot(thId)
      const asst = (snap.activeThread?.messages || []).find((m) => m.role === 'assistant')
      if (asst && asst.status === 'done') break
      await new Promise((r) => setTimeout(r, 25))
    }
    const snap = mgr.getSnapshot(thId)
    const asst = (snap.activeThread?.messages || []).find((m) => m.role === 'assistant')
    assert.equal(asst?.status, 'done')
    assert.equal(workerRuns, 1) // NEVER re-ran worker!
    assert.equal(brainCalls, 3) // 1 dispatch + 1 draft + 1 tool-free revision
    assert.equal(asst?.groundingCheck?.revised, true)
    assert.equal(asst?.groundingCheck?.status, 'PASS')
    assert.match(asst?.content || '', /核实后修正/)

    const evs = mgr.readEvents(thId).events
    assert.ok(evs.some((e) => e.type === 'judge.grounding' && e.payload?.revised === true))
  } finally {
    mgr.dispose?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v8.2 integration: MemoryGate ENFORCE supersedes conflicting memory or skips duplicate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v82-memgate-'))
  const storePath = path.join(tmpDir, 'threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  const calls = { add: 0, supersede: 0, lastSupersede: null }
  let gateModeResp = 'supersede'

  const superAgent = {
    getSnapshot: () => ({
      roster: [],
      worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'Demo · main', folderName: 'Demo', branch: 'main' }],
      policy: {
        ...ACTIVE_SYS1_POLICY,
        decisionHarness: { guard: 'off', supervision: 'off', grounding: 'off', memoryGate: 'enforce' }
      }
    })
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent,
    memfwRecaller: null,
    fetchImpl: async () => {
      if (gateModeResp === 'supersede') {
        return makeJsonResponse({
          answers: {
            worth_saving: { type: 'noul', noul: 0.92 },
            action: {
              type: 'choice',
              choice: 'supersede',
              confidence: 0.9,
              probabilities: { supersede: 0.9, add_new: 0.06, skip_duplicate: 0.04 }
            }
          }
        })
      }
      return makeJsonResponse({
        answers: {
          worth_saving: { type: 'noul', noul: 0.12 },
          action: {
            type: 'choice',
            choice: 'skip_duplicate',
            confidence: 0.91,
            probabilities: { skip_duplicate: 0.91, add_new: 0.05, supersede: 0.04 }
          }
        }
      })
    },
    memfwBridge: {
      recall: async () => ({
        ok: true,
        memories: [{ id: 'deadbeef1234', title: '旧决策端口 8093', snippet: '运行在 8093' }]
      }),
      add: async (args) => {
        calls.add += 1
        return { ok: true, id: 'new111111111', title: args.title, type: args.type }
      },
      supersede: async (args) => {
        calls.supersede += 1
        calls.lastSupersede = args
        return { ok: true, id: 'sup222222222', supersededMemoryId: args.memoryId, title: args.title }
      }
    }
  })

  try {
    const res1 = await mgr.saveToMemfw({
      title: '决策端口迁移 8094',
      body: '本地 Nemotron SystemOne 服务已切换至 127.0.0.1:8094',
      type: 'decision'
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.supersededByMemoryGate, true)
    assert.equal(calls.supersede, 1)
    assert.equal(calls.add, 0)
    assert.equal(calls.lastSupersede.memoryId, 'deadbeef1234')

    gateModeResp = 'skip'
    const res2 = await mgr.saveToMemfw({
      title: '临时调试日志',
      body: 'debug output 123',
      type: 'decision'
    })
    assert.equal(res2.ok, true)
    assert.equal(res2.skippedByMemoryGate, true)
    assert.equal(calls.add, 0)
    assert.equal(calls.supersede, 1)
  } finally {
    mgr.dispose?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
