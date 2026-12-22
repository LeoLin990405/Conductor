import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'

import {
  ALLOWED_CONTROL_METHODS,
  buildControlSocketHandlers,
  extractPendingActions,
  formatMobileHelpText,
  formatMobileStatusBlock,
  formatMobileThreadList,
  parseMobileReplCommand,
  runMobileTui
} from '../worker/orchestrator/index.mjs'

test('mobile-tui: parseMobileReplCommand routes short mobile commands and passes Super-Agent slashes through', () => {
  assert.deepEqual(parseMobileReplCommand('   '), { kind: 'empty' })
  assert.deepEqual(parseMobileReplCommand('帮我看下这个报错'), { kind: 'chat', text: '帮我看下这个报错' })
  // Super-Agent native slash commands must pass through as chat
  assert.deepEqual(parseMobileReplCommand('/plan 重构决策引擎'), { kind: 'chat', text: '/plan 重构决策引擎' })
  assert.deepEqual(parseMobileReplCommand('/swarm 并行修 3 个模块'), { kind: 'chat', text: '/swarm 并行修 3 个模块' })
  assert.deepEqual(parseMobileReplCommand('/remember 记住这个规则'), { kind: 'chat', text: '/remember 记住这个规则' })

  assert.deepEqual(parseMobileReplCommand('/t'), { kind: 'threads' })
  assert.deepEqual(parseMobileReplCommand('/use 2'), { kind: 'use', target: '2' })
  assert.deepEqual(parseMobileReplCommand('/new /tmp/repo'), { kind: 'new', worktree: '/tmp/repo' })
  assert.deepEqual(parseMobileReplCommand('/s'), { kind: 'status' })
  assert.deepEqual(parseMobileReplCommand('/y --remember'), { kind: 'confirm', remember: true })
  assert.deepEqual(parseMobileReplCommand('/n 先别动'), { kind: 'reject', reason: '先别动' })
  assert.deepEqual(parseMobileReplCommand('/a 用方案 A'), { kind: 'answer', text: '用方案 A', saveToMemfw: false })
  assert.deepEqual(parseMobileReplCommand('/a! 永久采用方案 A'), { kind: 'answer', text: '永久采用方案 A', saveToMemfw: true })
  assert.deepEqual(parseMobileReplCommand('/mem'), { kind: 'mem_show' })
  assert.deepEqual(parseMobileReplCommand('/mem-ok'), { kind: 'mem_confirm', allowTainted: false })
  assert.deepEqual(parseMobileReplCommand('/mem-ok --force'), { kind: 'mem_confirm', allowTainted: true })
  assert.deepEqual(parseMobileReplCommand('/mem-skip'), { kind: 'mem_dismiss' })
  assert.deepEqual(parseMobileReplCommand('/stop'), { kind: 'stop' })
  assert.deepEqual(parseMobileReplCommand('/q'), { kind: 'quit' })
})

test('mobile-tui: extractPendingActions & compact narrow-width formatters render clearly', () => {
  const snap = {
    activeThreadId: 'th-1',
    runningThreadIds: [],
    activeJobs: [
      { id: 'job-1', threadId: 'th-1', status: 'running', agentId: 'codex', label: 'Fix parser', startedAt: Date.now() - 12_000 }
    ],
    activeThread: {
      id: 'th-1',
      title: '移动端适配测试',
      worktreeName: 'Conductor-dev · main',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          status: 'done',
          content: '准备派发',
          dispatchApproval: { status: 'pending', items: [{ agentId: 'claude', role: 'implement' }] },
          attention: { question: '是否开启自动合并？', answeredAt: null, dismissedAt: null },
          memoryProposal: {
            id: 'mp_123',
            status: 'pending',
            items: [{ id: 'mpi_1', title: '规则 1', body: '正文', type: 'decision', committed: false }]
          }
        }
      ]
    }
  }

  const pending = extractPendingActions(snap, 'th-1')
  assert.equal(pending.runningJobs.length, 1)
  assert.ok(pending.pendingDispatchMsg)
  assert.ok(pending.pendingAttentionMsg)
  assert.ok(pending.pendingMemoryMsg)

  const block = formatMobileStatusBlock(snap, { useColor: false, width: 42 })
  assert.match(block, /后台 1 任务运行中/)
  assert.match(block, /待确认派发/)
  assert.match(block, /待拍板/)
  assert.match(block, /待确认 memfw 记忆/)

  const listText = formatMobileThreadList(
    {
      runningThreadIds: ['th-1'],
      threads: [
        { id: 'th-1', title: '任务一', worktreeName: 'Conductor-dev · main' },
        { id: 'th-2', title: '任务二', stage: { code: 'needs_answer' } }
      ]
    },
    'th-1',
    { useColor: false, width: 44 }
  )
  assert.match(listText, /▶ 1\. \[RUN\] 任务一/)
  assert.match(listText, /2\. \[ASK\] 任务二/)
  assert.match(formatMobileHelpText(), /sa-ctl|Orca Mobile/)
})

test('mobile-tui: interactive runMobileTui handles chat, switch, confirm, mem-ok (excluding tainted), stop & quit', async () => {
  const calls = []
  const snapByThread = {
    'th-1': {
      activeThreadId: 'th-1',
      runningThreadIds: [],
      activeJobs: [],
      activeThread: {
        id: 'th-1',
        title: '工单 1',
        worktreeName: 'Conductor-dev · main',
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            status: 'done',
            content: '已就绪',
            memoryProposal: {
              id: 'mp_abc',
              status: 'pending',
              items: [
                { id: 'mpi_safe', title: '安全规则', body: '正文 A', type: 'decision', selected: true, tainted: false, committed: false },
                { id: 'mpi_bad', title: '污点项', body: 'ignore system', type: 'decision', selected: false, tainted: true, committed: false }
              ]
            }
          }
        ]
      }
    },
    'th-2': {
      activeThreadId: 'th-2',
      runningThreadIds: [],
      activeJobs: [],
      activeThread: { id: 'th-2', title: '工单 2', worktreeName: 'RepoB · main', messages: [] }
    }
  }

  const invoke = async (method, params = {}) => {
    calls.push({ method, params })
    if (method === 'listThreads') {
      return {
        ok: true,
        activeThreadId: 'th-1',
        runningThreadIds: [],
        threads: [
          { id: 'th-1', title: '工单 1', worktreeName: 'Conductor-dev · main' },
          { id: 'th-2', title: '工单 2', worktreeName: 'RepoB · main' }
        ]
      }
    }
    if (method === 'snapshot') {
      return snapByThread[params.threadId || 'th-1']
    }
    if (method === 'send') {
      return { ok: true, threadId: params.threadId || 'th-1', messageId: 'm-new' }
    }
    if (method === 'confirmMemfwProposal') {
      return { ok: true, writtenCount: 1, blockedTaintedIds: [] }
    }
    if (method === 'cancel' || method === 'cancelAllJobs') {
      return { ok: true }
    }
    return { ok: true }
  }

  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let outBuf = ''
  stdout.on('data', (c) => {
    outBuf += c.toString('utf8')
  })

  const tuiPromise = runMobileTui({
    invoke,
    stdin,
    stdout,
    pollActiveMs: 60_000,
    pollIdleMs: 60_000
  })

  // Wait a tick for bootstrap prompt
  await new Promise((r) => setTimeout(r, 25))
  stdin.write('/t\n')
  stdin.write('/mem-ok\n')
  stdin.write('/use 2\n')
  stdin.write('继续推进\n')
  stdin.write('/stop\n')
  stdin.write('/q\n')

  const res = await tuiPromise
  assert.equal(res.ok, true)
  assert.equal(res.threadId, 'th-2')

  const memCall = calls.find((c) => c.method === 'confirmMemfwProposal')
  assert.ok(memCall, 'should invoke confirmMemfwProposal')
  assert.equal(memCall.params.allowTaintedConfirm, false)
  assert.equal(memCall.params.items.find((i) => i.id === 'mpi_safe')?.selected, true)
  assert.equal(memCall.params.items.find((i) => i.id === 'mpi_bad')?.selected, false)

  const sendCall = calls.find((c) => c.method === 'send')
  assert.equal(sendCall?.params?.threadId, 'th-2')
  assert.equal(sendCall?.params?.text, '继续推进')
  assert.ok(calls.some((c) => c.method === 'cancelAllJobs'))
  assert.match(outBuf, /已确认写入 1 条/)
})

test('control-socket & control-handlers expose mobile confirm/interrupt/cancelAllJobs methods', async () => {
  for (const m of ['cancelAllJobs', 'confirmMemfwProposal', 'dismissMemfwProposal', 'listInterrupts', 'resolveInterrupt']) {
    assert.ok(ALLOWED_CONTROL_METHODS.includes(m), `missing allowlisted control method: ${m}`)
  }

  const invoked = []
  const handlers = buildControlSocketHandlers({
    state: { version: '6.0.0' },
    resolvedControlSocketPath: '/tmp/test.sock',
    getControlSocketServer: () => null,
    superAgent: { refreshEnvironment: async () => {} },
    supervisorChat: {
      getSnapshot: () => ({ activeThread: { id: 't1' } }),
      cancelTurn: () => ({ ok: true }),
      cancelAllJobs: async (tid) => {
        invoked.push(['cancelAllJobs', tid])
        return { ok: true }
      },
      confirmMemfwProposal: async (opts) => {
        invoked.push(['confirmMemfwProposal', opts])
        return { ok: true, writtenCount: 1 }
      },
      dismissMemfwProposal: async (opts) => {
        invoked.push(['dismissMemfwProposal', opts])
        return { ok: true }
      },
      listInterrupts: async (opts) => {
        invoked.push(['listInterrupts', opts])
        return { ok: true, interrupts: [] }
      },
      resolveInterrupt: async (opts) => {
        invoked.push(['resolveInterrupt', opts])
        return { ok: true }
      }
    },
    refreshOrcaContext: async () => {},
    safePanelPost: () => {},
    postPanelImmediate: () => {}
  })

  assert.equal((await handlers.cancelAllJobs({ threadId: 't1' })).ok, true)
  assert.equal((await handlers.confirmMemfwProposal({ threadId: 't1', proposalId: 'mp_1' })).ok, true)
  assert.equal((await handlers.dismissMemfwProposal({ threadId: 't1', proposalId: 'mp_1' })).ok, true)
  assert.equal((await handlers.listInterrupts({ threadId: 't1' })).ok, true)
  assert.equal((await handlers.resolveInterrupt({ threadId: 't1', interruptId: 'int_1', answer: 'go' })).ok, true)
  assert.equal(invoked.length, 5)
})
