import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  appendStagedMemoryProposal,
  buildMemoryProposalBundle,
  commitMemoryProposal,
  deleteMemfwMemory,
  drainStagedMemoryProposals,
  extractMemoryProposalsFromMessage
} from '../worker/knowledge/index.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'
import { parseFreehandActions } from '../worker/orchestrator/freehand-runtime.mjs'
import { resolveFreehandSlashPreflight } from '../worker/orchestrator/freehand-slash.mjs'
import { createWorkerRuntime } from '../worker/main.mjs'

test('v9.8 memory-proposal engine: extract, stage/drain, read-only pre-check, selective commit & deleteMemfwMemory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v98-mp-'))
  try {
    // 1. Multi-section extraction from assistant markdown
    const extracted = extractMemoryProposalsFromMessage({
      worktreeName: 'Conductor-dev · main',
      content: [
        '## 架构决定：实时记忆确认卡',
        '所有 memfw 长期记忆写入必须经过对话内实时勾选确认，未经确认绝不自动落盘。',
        '',
        '### 踩坑记录：作用域声明',
        '避免在 if (!loopMessages) 块内声明后续跨块引用的变量，否则会触发 ReferenceError。'
      ].join('\n')
    })
    assert.equal(extracted.length, 2)
    assert.equal(extracted[0].type, 'decision')
    assert.equal(extracted[1].type, 'pitfall')

    // 2. Stage & drain via scratch jsonl (used by `bin/sa-mem propose`)
    const staged = appendStagedMemoryProposal({
      scratchDir: tmpDir,
      title: 'Homelab M5 访问红线',
      body: 'M5 严禁连接 M2，保持 trusted_devices_only = true。',
      type: 'preference',
      privacy: 'personal'
    })
    assert.equal(staged.ok, true)
    const drained = drainStagedMemoryProposals(tmpDir)
    assert.equal(drained.length, 1)
    assert.equal(drained[0].title, 'Homelab M5 访问红线')
    // Second drain is empty (idempotent consume)
    assert.equal(drainStagedMemoryProposals(tmpDir).length, 0)

    // 3. Read-only pre-check: NEVER invokes add/supersede; tags duplicate as skip (unchecked) & exact title as supersede
    const addCalls = []
    const supCalls = []
    const fakeBridge = {
      recall: async ({ query }) => {
        if (query.includes('Homelab')) {
          return {
            ok: true,
            memories: [{ id: 'aabbccddeeff', title: 'Homelab M5 访问红线', excerpt: '旧版本规则' }]
          }
        }
        return { ok: true, memories: [] }
      },
      add: async (args) => {
        addCalls.push(args)
        return { ok: true, id: `newid${addCalls.length}12345`, title: args.title, type: args.type }
      },
      supersede: async (args) => {
        supCalls.push(args)
        return { ok: true, id: 'supnew123456', supersededMemoryId: args.memoryId, title: args.title }
      }
    }

    const bundle = await buildMemoryProposalBundle({
      rawItems: [
        { title: 'Homelab M5 访问红线', body: 'M5 严禁连接 M2，且空信任列表不得弱化。', type: 'preference' },
        { title: '重复琐碎日志', body: '这是一条重复的测试日志记录，不需要入库。', type: 'fact' },
        { title: '全新发布规约', body: '每次发版后必须同步公仓并确认 Ubuntu CI 绿灯。', type: 'decision' }
      ],
      source: 'agent_propose',
      vaultRoot: '/tmp/fake-vault',
      bridge: fakeBridge,
      memoryGateMode: 'enforce',
      memoryGateEvaluator: async ({ candidateFact }) => {
        if (candidateFact.includes('重复琐碎日志')) {
          return { status: 'PASS', mode: 'enforce', worthSavingProb: 0.12, action: 'skip_duplicate', shouldSkip: true }
        }
        return { status: 'PASS', mode: 'enforce', worthSavingProb: 0.91, action: 'add', shouldSkip: false }
      }
    })

    // Zero writes during pre-check!
    assert.equal(addCalls.length, 0)
    assert.equal(supCalls.length, 0)
    assert.equal(bundle.status, 'pending')
    assert.equal(bundle.items.length, 3)

    const itemSup = bundle.items.find((i) => i.title.includes('Homelab'))
    const itemDup = bundle.items.find((i) => i.title.includes('重复琐碎日志'))
    const itemNew = bundle.items.find((i) => i.title.includes('全新发布规约'))
    assert.equal(itemSup.recommendedAction, 'supersede')
    assert.equal(itemSup.suggestedTargetId, 'aabbccddeeff')
    assert.equal(itemSup.selected, true)
    assert.equal(itemDup.recommendedAction, 'skip')
    assert.equal(itemDup.selected, false)
    assert.equal(itemNew.recommendedAction, 'add')
    assert.equal(itemNew.selected, true)

    // 4. Commit ONLY selected items (with user edit on title)
    const commitRes = await commitMemoryProposal({
      proposal: bundle,
      submittedItems: [
        { ...itemSup, selected: true, action: 'supersede', targetMemoryId: 'aabbccddeeff' },
        { ...itemDup, selected: false },
        { ...itemNew, selected: true, title: '全新发布规约（用户微调）', action: 'add', privacy: 'shared' }
      ],
      vaultRoot: '/tmp/fake-vault',
      bridge: fakeBridge
    })
    assert.equal(commitRes.ok, true)
    assert.equal(commitRes.writtenCount, 2)
    assert.equal(commitRes.supersededCount, 1)
    assert.equal(commitRes.failedCount, 0)
    assert.equal(supCalls.length, 1)
    assert.equal(supCalls[0].memoryId, 'aabbccddeeff')
    assert.equal(addCalls.length, 1)
    assert.equal(addCalls[0].title, '全新发布规约（用户微调）')
    assert.equal(addCalls[0].privacy, 'shared')

    // 5. deleteMemfwMemory rejects unsafe IDs and invokes `delete <id> -r <vault> --apply`
    const badDel = await deleteMemfwMemory({ memoryId: '../etc/passwd', execRunner: async () => ({ stdout: '' }) })
    assert.equal(badDel.ok, false)
    let capturedArgs = null
    const okDel = await deleteMemfwMemory({
      memoryId: 'deadbeef1234',
      vaultRoot: '/tmp/fake-vault',
      execRunner: async (_bin, args) => {
        capturedArgs = args
        return { stdout: 'deleted deadbeef1234' }
      }
    })
    assert.equal(okDel.ok, true)
    assert.deepEqual(capturedArgs, ['delete', 'deadbeef1234', '-r', '/tmp/fake-vault', '--apply'])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v9.8 in-chat real-time confirmation flow: /remember + Brain memoryProposals -> pending card -> confirm -> undo & dismiss', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v98-chat-'))
  try {
    // 1. /remember slash directive & parseFreehandActions reply.memoryProposals
    const slash = resolveFreehandSlashPreflight({ text: '/remember 记住这次并发锁的设计结论', roster: [] })
    assert.equal(slash.ok, true)
    assert.equal(slash.modifiers.remember, true)
    assert.match(slash.brainPrompt, /\[FREEHAND_REMEMBER\]/)
    assert.match(slash.brainPrompt, /memoryProposals/)

    const parsed = parseFreehandActions(
      JSON.stringify({
        action: 'reply',
        content: '已为你整理 2 条待确认记忆草案。',
        memoryProposals: [
          { title: '发布门禁', body: '合并前必须跑通 291+ 单测并过隐私扫描。', type: 'decision' },
          { title: '流式围栏坑', body: '切勿在 JSON 字符串内全局剥离反引号。', type: 'pitfall' }
        ]
      })
    )
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].memoryProposals.length, 2)

    // 2. End-to-end turn with mocked Brain & memfw bridge (strict fail-closed: 0 writes until confirm!)
    const added = []
    const deleted = []
    const memfwBridge = {
      recall: async () => ({ ok: true, memories: [] }),
      add: async (args) => {
        const id = `mem${added.length + 1}abcdef12`
        added.push({ ...args, id })
        return { ok: true, id, title: args.title, type: args.type, privacy: args.privacy || null }
      },
      supersede: async (args) => ({ ok: true, id: 'sup123456789', supersededMemoryId: args.memoryId, title: args.title }),
      delete: async ({ memoryId }) => {
        deleted.push(memoryId)
        return { ok: true, id: memoryId }
      }
    }

    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: 'reply',
                content: '已提炼本次结论，请在下方确认卡勾选写入 memfw。',
                memoryProposals: [
                  { title: '发布门禁', body: '合并前必须跑通全部单测并执行隐私扫描。', type: 'decision' },
                  { title: '流式围栏坑', body: '不要在 extractTopLevelJsonObjects 里全局替换代码围栏。', type: 'pitfall' }
                ]
              })
            }
          }
        ]
      })
    })

    const chat = createSupervisorChatManager({
      storePath: path.join(tmpDir, 'threads.json'),
      threadsBaseDir: path.join(tmpDir, 'threads'),
      memfwVaultRoot: path.join(tmpDir, 'vault'),
      memfwBridge,
      memfwRecaller: null,
      skillHubRecaller: null,
      fetchImpl: fakeFetch,
      superAgent: {
        getSnapshot: () => ({
          roster: [],
          policy: { decisionHarness: { guard: 'off', supervision: 'off', grounding: 'off', memoryGate: 'off' } }
        })
      },
      workspaceResolver: () => ({ id: 'ws1', displayName: 'Conductor-dev · main', path: tmpDir })
    })

    try {
      const sent = await chat.sendMessage({ text: '/remember 总结发布门禁与流式围栏坑' })
      const threadId = sent.threadId
      // Wait for background turn to settle
      let assistantMsg = null
      for (let i = 0; i < 60; i += 1) {
        const snap = chat.getSnapshot(threadId)
        const last = (snap.activeThread?.messages || []).slice(-1)[0]
        if (last?.role === 'assistant' && last.status === 'done') {
          assistantMsg = last
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(assistantMsg, 'assistant turn should complete')
      assert.equal(added.length, 0, 'strict fail-closed: ZERO memfw writes before human confirmation')
      assert.ok(assistantMsg.memoryProposal, 'inline memoryProposal card must attach automatically')
      assert.equal(assistantMsg.memoryProposal.status, 'pending')
      assert.equal(assistantMsg.memoryProposal.items.length, 2)

      // User selects ONLY the first item and clicks Confirm
      const [first, second] = assistantMsg.memoryProposal.items
      const confirmed = await chat.confirmMemfwProposal({
        threadId,
        msgId: assistantMsg.id,
        proposalId: assistantMsg.memoryProposal.id,
        items: [
          { ...first, selected: true, title: '发布门禁（已确认）' },
          { ...second, selected: false }
        ]
      })
      assert.equal(confirmed.ok, true)
      assert.equal(confirmed.writtenCount, 1)
      assert.equal(added.length, 1)
      assert.equal(added[0].title, '发布门禁（已确认）')
      assert.equal(confirmed.proposal.status, 'committed')

      // Undo the committed item
      const writtenId = confirmed.results[0].id
      const undone = await chat.undoMemfwProposalItem({
        threadId,
        msgId: assistantMsg.id,
        proposalId: assistantMsg.memoryProposal.id,
        memoryId: writtenId
      })
      assert.equal(undone.ok, true)
      assert.deepEqual(deleted, [writtenId])
      assert.ok(undone.proposal.results[0].undoneAt)

      // Re-propose on-demand & dismiss -> zero extra writes
      const reProposed = await chat.proposeMemfw({ threadId, msgId: assistantMsg.id })
      assert.equal(reProposed.ok, true)
      assert.equal(reProposed.proposal.status, 'pending')
      const dismissed = await chat.dismissMemfwProposal({
        threadId,
        msgId: assistantMsg.id,
        proposalId: reProposed.proposal.id
      })
      assert.equal(dismissed.ok, true)
      assert.equal(dismissed.proposal.status, 'dismissed')
      assert.equal(added.length, 1, 'dismiss must never write to memfw')
    } finally {
      chat.stop?.()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v9.8 worker main.mjs registers and disposes memfw proposal RPC handlers cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v98-rpc-'))
  const handlers = new Map()
  const fakeOrca = {
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn)
        return { dispose: () => handlers.delete(name) }
      },
      post: () => {}
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    statusBar: { setItem: async () => {} },
    settings: { get: async () => false, onDidChange: () => ({ dispose() {} }) },
    host: { has: () => false, call: async () => ({}) }
  }
  const rt = createWorkerRuntime(fakeOrca, {
    superAgentStorePath: path.join(tmpDir, 'missions.json'),
    supervisorThreadsPath: path.join(tmpDir, 'threads.json'),
    disablePoller: true
  })
  try {
    await rt.start()
    for (const rpc of [
      'supervisor.memfwPropose',
      'supervisor.memfwConfirmProposal',
      'supervisor.memfwDismissProposal',
      'supervisor.memfwUndoItem'
    ]) {
      assert.ok(handlers.has(rpc), `missing RPC handler ${rpc}`)
    }
  } finally {
    await rt.stop()
    assert.equal(handlers.size, 0, 'all v9.8 memfw proposal RPC disposables must clean up on stop')
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
