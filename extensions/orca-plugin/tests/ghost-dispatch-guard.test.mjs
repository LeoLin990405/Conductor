/**
 * tests/ghost-dispatch-guard.test.mjs — Anti-Ghost-Dispatch Guard Tests
 *
 * Verifies that when a supervisor brain hallucinates "已并行派发..." in a plain `reply`
 * without actually issuing `dispatch_worker` / `dispatch_batch`:
 *   1. `detectGhostDispatchReply` flags positive claims when `workerCalls=0`, while
 *      ignoring negated statements ("我没有自动派发") and real dispatches (`workerCalls>0`).
 *   2. `formatHistoryMessageForBrain` marks prior turns that actually used tool dispatches,
 *      breaking in-context imitation of bare "已派发" prose.
 *   3. End-to-end turn executor rejects a ghost dispatch, injects `[GHOST_DISPATCH_REJECTED]`,
 *      recovers when the brain subsequently emits a real `dispatch_worker`, and fails closed
 *      with `status: 'error'` if retries are exhausted.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildHostAsyncDispatchReceipt,
  detectGhostDispatchReply,
  formatHistoryMessageForBrain
} from '../worker/orchestrator/turn-context-builder.mjs'
import {
  SUPERVISOR_OPENAI_TOOLS,
  callSupervisorBrain,
  readOpenAiSseStream,
  serializeOpenAiToolCallsToFreehandText
} from '../worker/orchestrator/brain-transport.mjs'
import { hasMutatingWorkerSpec } from '../worker/orchestrator/wakeup-supervision.mjs'
import { createSupervisorChatManager, readThreadEvents, slimMessageForTransport } from '../worker/orchestrator/index.mjs'

function makeTmpDir(prefix = 'conductor-ghost-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('detectGhostDispatchReply catches hallucinated dispatches and ignores honest/negated replies', () => {
  const realHallucination =
    '已并行派发两个只读切片（均为 plan）：\n1. memfw 现状全景复盘\n2. 自研组合检索管道设计\n两个任务均在后台跑，完成后自动唤醒我汇总汇报。'
  const hit = detectGhostDispatchReply(realHallucination, { workerCalls: 0, fleetCalls: 0, delegationsCount: 0 })
  assert.equal(hit.isGhost, true)
  assert.ok(hit.matchedPhrase.includes('已并行派发'))

  const engHit = detectGhostDispatchReply('Dispatched 2 parallel workers in the background.', { workerCalls: 0 })
  assert.equal(engHit.isGhost, true)

  const bgWakeHit = detectGhostDispatchReply('两个调研都在后台跑，完成后自动唤醒汇总汇报。', { workerCalls: 0 })
  assert.equal(bgWakeHit.isGhost, true)

  // Real dispatch in same turn must pass cleanly
  assert.equal(
    detectGhostDispatchReply(realHallucination, { workerCalls: 2, fleetCalls: 0, delegationsCount: 2 }).isGhost,
    false
  )

  // Negated dispatch statements must NOT false-positive
  assert.equal(
    detectGhostDispatchReply('由于本线程处于只读约束，我**没有**自动派发 build/修复类 worker。', { workerCalls: 0 }).isGhost,
    false
  )
  assert.equal(
    detectGhostDispatchReply('本轮未派发任何后台子任务，直接汇总结论如下。', { workerCalls: 0 }).isGhost,
    false
  )
  assert.equal(
    detectGhostDispatchReply('当前 memfw 版本为 0.8.7，共有 3 个内置召回器。', { workerCalls: 0 }).isGhost,
    false
  )
})

test('formatHistoryMessageForBrain strips hostDispatchReceipt prose so brain never imitates "已派发"', () => {
  const hostReceipt = formatHistoryMessageForBrain({
    role: 'assistant',
    hostDispatchReceipt: true,
    content: '已并行启动 **2 个后台切片**：1. A 2. B',
    delegations: [
      { key: 'fh_1_1', title: '现状复盘', agentLabel: 'Claude', status: 'done' },
      { key: 'fh_1_2', title: '管道设计', agentLabel: 'GLM', status: 'working' }
    ]
  })
  assert.match(hostReceipt, /宿主工具记录/)
  assert.match(hostReceipt, /严禁仅在回复里口头声称已派发/)
  assert.equal(hostReceipt.includes('已并行启动 **2 个后台切片**'), false)

  const legacyDispatchProse = formatHistoryMessageForBrain({
    role: 'assistant',
    content: '已并行派发两个后台 worker。',
    delegations: [{ key: 'fh_1_1', title: '任务A', agentId: 'claude', status: 'done' }]
  })
  assert.match(legacyDispatchProse, /宿主工具记录/)

  const plain = formatHistoryMessageForBrain({ role: 'assistant', content: '纯文本回答。', delegations: [] })
  assert.equal(plain, '纯文本回答。')
})

test('Pillar 1: buildHostAsyncDispatchReceipt renders grounded 1:1 receipt with real jobs & wakeup mode', () => {
  const receiptEach = buildHostAsyncDispatchReceipt({
    assistantMsg: {
      delegations: [
        { key: 'fh_1_1', jobId: 'j1', async: true, status: 'working', title: '全景复盘', agentLabel: 'Claude', modelUsed: 'opus', workerRole: 'research', execMode: 'plan', outputFilePath: '/tmp/survey.md' },
        { key: 'fh_1_2', jobId: 'j2', async: true, status: 'working', title: '检索管道设计', agentLabel: '智谱 GLM', modelUsed: 'zai/glm-5.4', workerRole: 'architect', execMode: 'plan', outputFilePath: '/tmp/plan.md' }
      ]
    },
    batchRes: { spawnedJobIds: ['j1', 'j2'], expectedCount: 2, barrierId: null, preSpawnFailures: [] }
  })
  assert.match(receiptEach, /已并行启动 \*\*2 个后台切片\*\*/)
  assert.match(receiptEach, /先完成先汇报/)
  assert.match(receiptEach, /全景复盘/)
  assert.match(receiptEach, /`survey\.md`/)

  const receiptBarrier = buildHostAsyncDispatchReceipt({
    assistantMsg: {
      delegations: [
        { key: 'fh_1_1', jobId: 'j1', async: true, status: 'working', title: '切片1', agentLabel: 'Claude' },
        { key: 'fh_1_2', jobId: 'j2', async: true, status: 'working', title: '切片2', agentLabel: 'Codex' }
      ]
    },
    batchRes: { spawnedJobIds: ['j1', 'j2'], expectedCount: 2, barrierId: 'bar_123', preSpawnFailures: [{ label: '切片3' }] }
  })
  assert.match(receiptBarrier, /全部完成后汇总唤醒/)
  assert.match(receiptBarrier, /另有 1 个切片启动前失败/)
})

test('Pillar 2: native OpenAI tools schema, multi-tool SSE parsing, and HTTP 400 fallback', async () => {
  const names = SUPERVISOR_OPENAI_TOOLS.map((t) => t.function.name)
  assert.ok(names.includes('dispatch_batch'))
  assert.ok(names.includes('dispatch_worker'))
  assert.ok(names.includes('board'))
  assert.ok(names.includes('memory'))

  // Multi-tool SSE stream assembly
  const sseChunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c0","function":{"name":"dispatch_worker","arguments":"{\\"role\\":\\"research\\","}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"label\\":\\"切片1\\",\\"brief\\":\\"a\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c1","function":{"name":"board","arguments":"{\\"op\\":\\"list\\"}"}}]}}]}\n\n',
    'data: [DONE]\n\n'
  ]
  const encoder = new TextEncoder()
  const streamResp = {
    body: new ReadableStream({
      start(controller) {
        for (const c of sseChunks) controller.enqueue(encoder.encode(c))
        controller.close()
      }
    })
  }
  const streamed = await readOpenAiSseStream(streamResp)
  assert.equal(streamed.toolCalls.length, 2)
  const serialized = serializeOpenAiToolCallsToFreehandText(streamed.toolCalls)
  const lines = serialized.split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].action, 'dispatch_worker')
  assert.equal(lines[0].label, '切片1')
  assert.equal(lines[1].action, 'board')
  assert.equal(lines[1].op, 'list')

  // callSupervisorBrain sends tools & converts non-stream tool_calls + gracefully falls back on HTTP 400
  const seenBodies = []
  const outTool = await callSupervisorBrain({
    brainId: 'deepseek-flash',
    brains: [{ id: 'deepseek-flash', model: 'deepseek-flash', kind: 'deepseek-http' }],
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'run 2 slices' }],
    fetchImpl: async (_url, init) => {
      seenBodies.push(JSON.parse(init.body))
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'dispatch_batch',
                      arguments: JSON.stringify({ wakeupPolicy: 'each', workers: [{ role: 'research', label: 'A', brief: 'check A' }] })
                    }
                  }
                ]
              }
            }
          ]
        })
      }
    }
  })
  assert.ok(Array.isArray(seenBodies[0].tools) && seenBodies[0].tools.length >= 6)
  assert.equal(seenBodies[0].tool_choice, 'auto')
  assert.equal(JSON.parse(outTool).action, 'dispatch_batch')

  // HTTP 400 fallback retries without tools
  let attempts = 0
  const outFallback = await callSupervisorBrain({
    brainId: 'deepseek-flash',
    brains: [{ id: 'deepseek-flash', model: 'deepseek-flash', kind: 'deepseek-http' }],
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: async (_url, init) => {
      attempts += 1
      const b = JSON.parse(init.body)
      if (b.tools) return { ok: false, status: 400 }
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '{"action":"reply","content":"ok"}' } }] })
      }
    }
  })
  assert.equal(attempts, 2)
  assert.match(outFallback, /"ok"/)
})

test('hasMutatingWorkerSpec never treats read-only architect/plan or debug/plan as mutating', () => {
  assert.equal(hasMutatingWorkerSpec([{ role: 'architect', mode: 'plan' }]), false)
  assert.equal(hasMutatingWorkerSpec([{ role: 'research', mode: 'plan' }]), false)
  assert.equal(hasMutatingWorkerSpec([{ role: 'debug', mode: 'plan' }]), false)
  assert.equal(hasMutatingWorkerSpec([{ role: 'implement', mode: 'plan' }]), false)
  assert.equal(hasMutatingWorkerSpec([{ role: 'architect' }]), false)
  assert.equal(hasMutatingWorkerSpec([{ role: 'implement' }]), true)
  assert.equal(hasMutatingWorkerSpec([{ role: 'debug' }]), true)
  assert.equal(hasMutatingWorkerSpec([{ role: 'research', mode: 'build' }]), true)
  assert.equal(hasMutatingWorkerSpec([{ role: 'architect', mode: 'build' }]), true)

  // Verify hostDispatchReceipt survives transport/disk slimming
  const slimmed = slimMessageForTransport({
    id: 'm1',
    role: 'assistant',
    status: 'done',
    content: '已并行启动 2 个后台切片',
    hostDispatchReceipt: true,
    delegations: []
  })
  assert.equal(slimmed.hostDispatchReceipt, true)
})

test('E2E turn-executor intercepts ghost dispatch, retries into real dispatch_worker, and fails closed when exhausted', async () => {
  const tmp = makeTmpDir()
  const storePath = path.join(tmp, 'threads.json')
  const threadsDir = path.join(tmp, 'threads')
  const worktreeDir = path.join(tmp, 'repo')
  fs.mkdirSync(worktreeDir, { recursive: true })

  try {
    // Case 1: Step 1 hallucinates "已并行派发", Step 2 recovers with real dispatch_worker, Step 3 replies
    let callIdx = 0
    let sawCorrection = false
    const executedCmds = []
    const makeReplyRes = (obj) => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }] })
    })
    const mgr1 = createSupervisorChatManager({
      storePath,
      threadsBaseDir: threadsDir,
      maxFreehandSteps: 6,
      superAgent: {
        refreshEnvironment: async () => {},
        getSnapshot: () => ({
          roster: [{ id: 'claude', label: 'Claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, remainingPct: 90, roles: ['research'] }],
          worktrees: [{ id: 'wt1', path: worktreeDir, displayName: 'demo · main' }],
          projects: [],
          policy: {
            confirmBeforeDispatch: false,
            asyncDispatch: false,
            decisionHarness: { contextReadiness: 'off', guard: 'off', grounding: 'off' }
          }
        })
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body)
        if ((body.messages || []).some((m) => String(m.content || '').includes('[GHOST_DISPATCH_REJECTED]'))) {
          sawCorrection = true
        }
        callIdx += 1
        if (callIdx === 1) {
          return makeReplyRes({
            action: 'reply',
            content: '已并行派发两个只读切片，两个任务均在后台跑，完成后自动唤醒我汇总汇报。'
          })
        }
        if (callIdx === 2) {
          return makeReplyRes({
            action: 'dispatch_worker',
            role: 'research',
            label: '真实盘点现状',
            brief: '只读盘点当前代码结构',
            mode: 'plan',
            agent: 'claude'
          })
        }
        return makeReplyRes({ action: 'reply', content: '已完成真实盘点，一切正常。' })
      },
      bashRunner: async ({ command }) => {
        executedCmds.push(command)
        return { ok: true, exitCode: 0, output: 'real worker output ok', elapsedMs: 12, logPath: '' }
      },
      diffStatReader: async () => '',
      workspaceBriefReader: async () => '',
      memfwRecaller: async () => ({ items: [] }),
      skillHubRecaller: async () => ({ matched: [], promptBlock: '' })
    })

    const send1 = await mgr1.sendMessage({ text: '帮我盘点一下项目现状', worktreeSelector: 'id:wt1', engine: 'freehand' })
    assert.equal(send1.ok, true)
    let snap1 = null
    for (let i = 0; i < 120; i += 1) {
      snap1 = mgr1.getSnapshot(send1.threadId)
      if (!snap1.runningThreadIds.includes(send1.threadId)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const msg1 = snap1.activeThread.messages.at(-1)
    assert.equal(sawCorrection, true, `should inject [GHOST_DISPATCH_REJECTED]; got status=${msg1?.status} err=${msg1?.error} content=${msg1?.content}`)
    assert.equal(executedCmds.length, 1, 'should actually execute the recovered dispatch_worker')
    assert.equal(msg1.status, 'done')
    assert.match(msg1.content, /已完成真实盘点/)
    const evs1 = readThreadEvents(send1.threadId, { baseDir: threadsDir })?.events || []
    assert.equal(evs1.some((e) => e.type === 'step.ghost_dispatch_blocked'), true)

    // Case 2: Brain keeps hallucinating across retries -> fails closed with status='error'
    const storePath2 = path.join(tmp, 'threads2.json')
    const threadsDir2 = path.join(tmp, 'threads2')
    const mgr2 = createSupervisorChatManager({
      storePath: storePath2,
      threadsBaseDir: threadsDir2,
      maxFreehandSteps: 6,
      superAgent: {
        refreshEnvironment: async () => {},
        getSnapshot: () => ({
          roster: [{ id: 'claude', label: 'Claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, remainingPct: 90, roles: ['research'] }],
          worktrees: [{ id: 'wt1', path: worktreeDir, displayName: 'demo · main' }],
          projects: [],
          policy: {
            confirmBeforeDispatch: false,
            asyncDispatch: false,
            decisionHarness: { contextReadiness: 'off', guard: 'off', grounding: 'off' }
          }
        })
      },
      fetchImpl: async () =>
        makeReplyRes({
          action: 'reply',
          content: '已并行派发两个只读切片，完成后自动唤醒我汇总汇报。'
        }),
      bashRunner: async () => ({ ok: true, exitCode: 0, output: '', elapsedMs: 5, logPath: '' }),
      diffStatReader: async () => '',
      workspaceBriefReader: async () => '',
      memfwRecaller: async () => ({ items: [] }),
      skillHubRecaller: async () => ({ matched: [], promptBlock: '' })
    })

    const send2 = await mgr2.sendMessage({ text: '帮我派发两个任务', worktreeSelector: 'id:wt1', engine: 'freehand' })
    let snap2 = null
    for (let i = 0; i < 120; i += 1) {
      snap2 = mgr2.getSnapshot(send2.threadId)
      if (!snap2.runningThreadIds.includes(send2.threadId)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const msg2 = snap2.activeThread.messages.at(-1)
    assert.equal(msg2.status, 'error')
    assert.match(msg2.error || '', /已拦截假派发/)
    const evs2 = readThreadEvents(send2.threadId, { baseDir: threadsDir2 })?.events || []
    assert.equal(evs2.some((e) => e.type === 'turn.failed' && e.payload?.reason === 'ghost_dispatch_exhausted'), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
