import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createSupervisorChatManager,
  diffChangedFiles,
  isWorkbenchArtifactPath
} from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-supervisor-test-'))
}

function makeMockSuperAgent(rosterOverride = null) {
  const roster = rosterOverride || [
    { id: 'codex', label: 'Codex', vendor: 'openai', orcaAgent: 'codex', available: true, depleted: false, remainingPct: 80, roles: ['implement', 'debug', 'review'] },
    { id: 'claude', label: 'Claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, depleted: false, remainingPct: 75, roles: ['architect', 'implement', 'review', 'research'] },
    { id: 'zcode', label: '智谱 GLM', vendor: 'zhipu', orcaAgent: 'zcode', available: true, depleted: false, remainingPct: 90, roles: ['research', 'implement'] }
  ]
  return {
    refreshEnvironment: async () => {},
    getSnapshot: () => ({
      roster,
      worktrees: [{ id: 'wt1', displayName: 'DemoApp', branch: 'main', path: os.tmpdir() }],
      projects: [],
      policy: { quotaHardStopPct: 95, maxConcurrentWorkers: 2 },
      circuitBreaker: { tripped: false }
    })
  }
}

async function waitUntilSettled(mgr, threadId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = mgr.getSnapshot(threadId)
    if (!snap.runningThreadIds.includes(threadId)) return snap
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for supervisor turn to settle')
}

test('direct reply path answers in-pane without spawning any shell/worker and persists 0600', async () => {
  const baseDir = makeTmpDir()
  const storePath = path.join(baseDir, 'super-threads.json')
  let bashCalled = 0

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: makeMockSuperAgent(),
    diffStatReader: async () => '',
    bashRunner: async () => {
      bashCalled += 1
      return { ok: true, exitCode: 0, output: 'should not run', elapsedMs: 10 }
    },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '上一轮已完成 3 个模块盘点，可直接开始第 1 步。' }) } }]
      })
    })
  })

  const sent = await mgr.sendMessage({ text: '帮我回顾一下上一步结论' })
  assert.equal(sent.ok, true)

  const snap = await waitUntilSettled(mgr, sent.threadId)
  assert.equal(bashCalled, 0)
  assert.equal(snap.mode, 'freehand-single-pane-supervisor')
  assert.equal('engines' in snap, false, 'legacy DAG engine selector should be retired')
  const msgs = snap.activeThread.messages
  assert.equal(msgs.length, 2)
  assert.equal(msgs[1].status, 'done')
  assert.match(msgs[1].content, /可直接开始第 1 步/)
  assert.equal(msgs[1].delegations.length, 0)

  const mode = fs.statSync(storePath).mode & 0o777
  assert.equal(mode, 0o600)
  mgr.stop()
})

test('Freehand multi-step bash + sa-worker delegation parses review verdict and captures diffStat', async () => {
  const baseDir = makeTmpDir()
  const bashCalls = []
  let fetchTurn = 0

  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'super-threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: makeMockSuperAgent(),
    diffStatReader: async () => ' extensions/app.js | 12 ++++++------\n 1 file changed',
    fetchImpl: async () => {
      fetchTurn += 1
      if (fetchTurn === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent codex --role implement "实现功能 X"',
                  timeout_s: 240,
                  label: '后台实现功能 X'
                })
              }
            }]
          })
        }
      }
      if (fetchTurn === 2) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent claude --role review "审阅功能 X"',
                  timeout_s: 180,
                  label: '跨厂代码审阅'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '## 汇总报告\n- 已完成实现并通过跨厂复核（APPROVE）。' } }]
        })
      }
    },
    bashRunner: async ({ command, onProgress }) => {
      bashCalls.push(command)
      onProgress?.({ tail: 'running quietly…', elapsedMs: 120 })
      if (command.includes('--role review')) {
        return { ok: true, exitCode: 0, output: '审阅无阻塞问题。\nVERDICT: APPROVE', elapsedMs: 200 }
      }
      return { ok: true, exitCode: 0, output: '功能 X 已实现并通过单测。', elapsedMs: 300 }
    }
  })

  const sent = await mgr.sendMessage({ text: '实现功能 X 并审阅', worktreeSelector: 'id:wt1' })
  const snap = await waitUntilSettled(mgr, sent.threadId)

  assert.equal(bashCalls.length, 2)
  const assistant = snap.activeThread.messages[1]
  assert.equal(assistant.status, 'done')
  assert.equal(assistant.engine, 'freehand')
  assert.match(assistant.content, /汇总报告/)
  assert.match(assistant.diffStat, /1 file changed/)
  assert.equal(assistant.delegations.length, 2)
  assert.equal(assistant.delegations[1].reviewVerdict, 'approved')
  assert.equal(assistant.meter.workerCalls, 2)
  mgr.stop()
})

test('offline brain falls back directly via sa-worker and switchable headless brain works', async () => {
  const baseDir = makeTmpDir()
  const fallbackCmds = []
  const calledBrains = []

  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'super-threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: makeMockSuperAgent(),
    diffStatReader: async () => '',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED 127.0.0.1:8093')
    },
    bashRunner: async ({ command }) => {
      fallbackCmds.push(command)
      return { ok: true, exitCode: 0, output: '只读盘点完成：共 3 个核心目录', elapsedMs: 80 }
    },
    headlessRunner: async ({ agent, prompt }) => {
      calledBrains.push(agent.orcaAgent)
      assert.match(prompt, /single JSON object/)
      return { ok: true, output: '{"action":"reply","content":"Claude 主管直接回答完成"}', elapsedMs: 50 }
    }
  })

  // 1. Offline DeepSeek HTTP falls back directly to silent sa-worker --role research
  const t1 = await mgr.sendMessage({ text: '只读盘点现状，别改文件' })
  const s1 = await waitUntilSettled(mgr, t1.threadId)
  assert.equal(s1.activeThread.messages[1].status, 'done')
  assert.match(s1.activeThread.messages[1].content, /只读盘点完成/)
  assert.equal(fallbackCmds.length, 1)
  assert.match(fallbackCmds[0], /sa-worker --agent auto --role research/)

  // 2. Switchable Claude headless brain answers directly without spawning extra shell
  const th2 = mgr.makeNewThread({ brainId: 'claude' })
  const t2 = await mgr.sendMessage({ threadId: th2.id, text: '你好主管', brainId: 'claude' })
  const s2 = await waitUntilSettled(mgr, t2.threadId)
  assert.equal(s2.activeThread.messages[1].status, 'done')
  assert.equal(s2.activeThread.messages[1].content, 'Claude 主管直接回答完成')
  assert.ok(calledBrains.includes('claude'))

  mgr.stop()
})

test('cancelTurn aborts in-flight Freehand bash step cleanly', async () => {
  const baseDir = makeTmpDir()
  let abortObserved = false
  let markBashStarted = null
  const bashStarted = new Promise((resolve) => {
    markBashStarted = resolve
  })

  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'super-threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: makeMockSuperAgent(),
    diffStatReader: async () => '',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              action: 'bash',
              command: 'sa-worker --agent codex "scan repo"',
              timeout_s: 300,
              label: '扫描大仓库'
            })
          }
        }]
      })
    }),
    bashRunner: ({ signal }) =>
      new Promise((resolve) => {
        markBashStarted?.()
        const onAbort = () => {
          abortObserved = true
          resolve({ ok: false, cancelled: true, exitCode: -1, output: '', error: '已取消执行', elapsedMs: 20 })
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
  })

  const sent = await mgr.sendMessage({ text: '扫描大仓库' })
  await bashStarted
  const cancelRes = mgr.cancelTurn(sent.threadId)
  assert.equal(cancelRes.ok, true)

  const snap = await waitUntilSettled(mgr, sent.threadId)
  assert.equal(abortObserved, true)
  assert.equal(snap.activeThread.messages[1].status, 'cancelled')

  // Calling cancelTurn on an already-settled thread must still return a fresh snapshot so stale UIs unlock immediately
  const staleCancel = mgr.cancelTurn(sent.threadId)
  assert.equal(staleCancel.ok, false)
  assert.equal(staleCancel.alreadySettled, true)
  assert.ok(staleCancel.snapshot)
  assert.deepEqual(staleCancel.snapshot.runningThreadIds, [])
  mgr.stop()
})

test('v5.1.2 supervisor executes multiple back-to-back JSON bash actions in parallel and auto-repairs malformed protocol JSON', async () => {
  const baseDir = makeTmpDir()
  let callIdx = 0
  let inFlight = 0
  let maxConcurrency = 0
  const seenUserTurns = []

  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'super-threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: makeMockSuperAgent(),
    diffStatReader: async () => '',
    fetchImpl: async (_url, init) => {
      callIdx += 1
      const body = JSON.parse(init.body)
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || ''
      seenUserTurns.push(lastUser)

      if (callIdx === 1) {
        // Step 1: malformed protocol JSON -> must trigger [FORMAT_ERROR] repair, NEVER leak into chat UI
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"action":"bash","command":"sa-worker --role research' } }]
          })
        }
      }
      if (callIdx === 2) {
        // Step 2: two back-to-back JSON bash objects (exact DeepSeek-1214 multi-dispatch pattern)
        const dual = [
          JSON.stringify({ action: 'bash', command: 'sa-worker --agent auto --role research "调研 FreeHand"', timeout_s: null, label: '调研微软FreeHand' }),
          '',
          JSON.stringify({ action: 'bash', command: 'sa-worker --agent auto --role research "梳理运行时"', timeout_s: null, label: '梳理现有运行时' })
        ].join('\n')
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: dual } }] })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已完成并行调研并汇总完毕。' }) } }]
        })
      }
    },
    bashRunner: async ({ command }) => {
      inFlight += 1
      maxConcurrency = Math.max(maxConcurrency, inFlight)
      await new Promise((r) => setTimeout(r, 40))
      inFlight -= 1
      return {
        ok: true,
        exitCode: 0,
        output: command.includes('FreeHand') ? 'FreeHand 调研结果：MIT 开源单工具框架' : '现有运行时：freehand-runtime.mjs',
        elapsedMs: 40
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '把运行时换成 FreeHand' })
  const snap = await waitUntilSettled(mgr, sent.threadId)
  const asst = snap.activeThread.messages[1]

  assert.equal(asst.status, 'done')
  assert.equal(asst.content, '已完成并行调研并汇总完毕。')
  assert.equal(asst.intro, '', 'stale format-repair intro must be cleared after completion')
  assert.equal(asst.delegations.length, 2, 'must spawn 2 distinct pills for parallel batch')
  assert.equal(asst.delegations[0].title, '调研微软FreeHand')
  assert.equal(asst.delegations[1].title, '梳理现有运行时')
  assert.equal(maxConcurrency, 2, 'both bash actions must execute concurrently via Promise.all')
  assert.match(seenUserTurns[1], /\[FORMAT_ERROR\]/, 'step 1 malformed JSON must trigger auto-repair prompt')
  assert.match(seenUserTurns[2], /\[BASH #1 \(调研微软FreeHand\)/)
  assert.match(seenUserTurns[2], /\[BASH #2 \(梳理现有运行时\)/)
  mgr.stop()
})

test('isWorkbenchArtifactPath & diffChangedFiles filter workbench noise and isolate per-step file edits', () => {
  assert.equal(isWorkbenchArtifactPath('untitled.superagent'), true)
  assert.equal(isWorkbenchArtifactPath('untitled-2.superagent'), true)
  assert.equal(isWorkbenchArtifactPath('.orca/super-agent.superagent'), true)
  assert.equal(isWorkbenchArtifactPath('docs/notes.memhub'), true)
  assert.equal(isWorkbenchArtifactPath('src/runtime.ts'), false)

  const before = [
    { status: 'M', path: 'src/old-dirty.ts', mtimeMs: 1000 },
    { status: 'M', path: 'src/re-edited.ts', mtimeMs: 1000 }
  ]
  const after = [
    { status: '??', path: 'untitled-2.superagent', mtimeMs: 2000 },
    { status: 'M', path: 'src/old-dirty.ts', mtimeMs: 1000 },
    { status: 'M', path: 'src/re-edited.ts', mtimeMs: 2500 },
    { status: '??', path: 'src/brand-new.ts', mtimeMs: 2600 }
  ]

  assert.deepEqual(diffChangedFiles(before, after), [
    { status: 'M', path: 'src/re-edited.ts' },
    { status: '??', path: 'src/brand-new.ts' }
  ])
})
