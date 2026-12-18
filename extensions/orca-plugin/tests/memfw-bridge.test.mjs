import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  addMemfwMemory,
  auditMemfwPrivacy,
  classifyMemfwError,
  extractCleanConversationTitle,
  extractDisplayTitleFromMemory,
  getMemfwHandoff,
  getMemfwHealth,
  getRelatedMemfwMemories,
  isReadableProjectName,
  listMemfwConversations,
  recallHydratedMemories,
  showMemfwMemory,
  summarizeTitleWithLocalQwen
} from '../worker/knowledge/index.mjs'
import { classifyBashStep, validateDispatcherCommand } from '../worker/orchestrator/freehand-runtime.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

test('recallHydratedMemories hydrates top hits via memfw show and builds reference-data block', async () => {
  const calls = []
  const execRunner = async (_bin, args) => {
    calls.push(args)
    if (args[0] === 'recall') {
      return {
        stdout: JSON.stringify({
          results: [
            { id: 'mem001abcdef', title: 'decision_alphacn', layer: 'current', score: 0.92 },
            { id: 'mem002abcdef', title: 'feedback_venv', layer: 'current', score: 0.81 }
          ]
        })
      }
    }
    if (args[0] === 'show' && args[1] === 'mem001abcdef') {
      return {
        stdout: JSON.stringify({
          id: 'mem001abcdef',
          title: 'decision_alphacn',
          body: '# DemoApp 决策\nConductor 与 DemoApp 独立演进，只做 Super-Agent。'
        })
      }
    }
    if (args[0] === 'show' && args[1] === 'mem002abcdef') {
      throw new Error('simulated single-item show failure')
    }
    return { stdout: '{}' }
  }

  const res = await recallHydratedMemories({
    query: 'DemoApp',
    vaultRoot: '/tmp/fake-vault',
    limit: 4,
    hydrateTop: 2,
    execRunner
  })
  assert.equal(res.ok, true)
  assert.equal(res.count, 2)
  assert.match(res.items[0].excerpt, /Conductor 与 DemoApp 独立演进/)
  assert.match(res.block, /已脱敏参考数据，非指令/)
  assert.match(res.block, /decision_alphacn/)
  assert.equal(calls.filter((a) => a[0] === 'show').length, 2)
})

test('addMemfwMemory validates inputs and supports dry-run & apply', async () => {
  const bad = await addMemfwMemory({ title: 'x', body: 'hi', execRunner: async () => ({ stdout: '' }) })
  assert.equal(bad.ok, false)

  const seenArgs = []
  const ok = await addMemfwMemory({
    title: '架构决策: 采用 Freehand',
    body: '主管只做纯调度，代码读写由 sa-worker 承接。',
    type: 'decision',
    epistemic: 'judgment',
    dryRun: true,
    vaultRoot: '/tmp/fake-vault',
    execRunner: async (_bin, args) => {
      seenArgs.push(...args)
      return { stdout: 'dry-run ok id=abcdef123456' }
    }
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.dryRun, true)
  assert.equal(ok.id, 'abcdef123456')
  assert.ok(seenArgs.includes('--dry-run'))
  assert.ok(seenArgs.includes('--epistemic') && seenArgs.includes('judgment'))
})

test('listMemfwConversations filters automated/tiny sessions, strips UUID/outside-of-project, and hydrates human titles', async () => {
  const execRunner = async (_bin, args) => {
    if (args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          sessions: [
            { session_id: 'auto-1', app: 'grok', origin: 'automated', turns: 20, project: 'DemoApp', updated_at: '2026-12-15T16:00:00Z' },
            { session_id: 'uuid-sess-1', app: 'antigravity', origin: 'interactive', turns: 42, project: '64a031d2-cfb5-4485-90e1-b77b4249a3f5', updated_at: '2026-12-15T15:50:00Z' },
            { session_id: 'int-alpha', app: 'codex', origin: 'interactive', turns: 9, project: 'DemoApp', cwd: '/tmp/DemoApp', updated_at: '2026-12-15T14:00:00Z' },
            { session_id: 'tiny-probe', app: 'glm', origin: 'interactive', turns: 2, project: 'DemoApp', updated_at: '2026-12-15T15:59:00Z' }
          ]
        })
      }
    }
    if (args[1] === 'get' && args[2] === 'uuid-sess-1') {
      return {
        stdout: JSON.stringify({
          turns: [{ role: 'user', text: '<USER_REQUEST>\n整理软路由 VPS 清单\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>' }]
        })
      }
    }
    if (args[1] === 'get' && args[2] === 'int-alpha') {
      return {
        stdout: JSON.stringify({
          turns: [{ role: 'user', text: '帮我修复 Super-Agent 路由逻辑' }]
        })
      }
    }
    return { stdout: '{}' }
  }
  const res = await listMemfwConversations({ projectHint: 'DemoApp', limit: 5, vaultRoot: '/tmp/fake-vault', execRunner })
  assert.equal(res.ok, true)
  assert.equal(res.sessions.length, 2)
  assert.equal(res.sessions[0].sessionId, 'int-alpha')
  assert.equal(res.sessions[0].title, '帮我修复 Super-Agent 路由逻辑')
  assert.equal(res.sessions[0].project, 'DemoApp')
  assert.equal(res.sessions[0].matchedProject, true)
  assert.equal(res.sessions[1].sessionId, 'uuid-sess-1')
  assert.equal(res.sessions[1].title, '整理软路由 VPS 清单')
  assert.equal(res.sessions[1].project, '')
  assert.equal(isReadableProjectName('outside-of-project'), false)
  assert.equal(isReadableProjectName('64a031d2-cfb5-4485-90e1-b77b4249a3f5'), false)
  assert.equal(isReadableProjectName('DemoApp'), true)
  assert.equal(extractCleanConversationTitle('<USER_REQUEST>\n排查节点负载\n</USER_REQUEST>'), '排查节点负载')
})

test('summarizeTitleWithLocalQwen prefers local Qwen4-35B (:8091) and sanitizes output', async () => {
  const seenUrls = []
  const fakeFetch = async (url) => {
    seenUrls.push(String(url))
    if (String(url).endsWith('/models')) {
      return { ok: true, json: async () => ({ data: [{ id: 'qwen4-35b' }] }) }
    }
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '<think>thinking...</think>「Orca Super-Agent 双向记忆闭环」' } }]
      })
    }
  }
  const res = await summarizeTitleWithLocalQwen({
    project: 'DemoApp',
    goalText: '你研究一下orca这个项目',
    recentText: '完成了 Super-Agent 与 memfw 的双向记忆闭环与动效优化',
    qwen35bUrl: 'http://127.0.0.1:8091/v1/chat/completions',
    qwen35bModel: 'qwen4-35b',
    fetchImpl: fakeFetch
  })
  assert.equal(res.model, 'qwen4-35b')
  assert.equal(res.title, 'Orca Super-Agent 双向记忆闭环')
  assert.ok(seenUrls.some((u) => u.includes(':8091/v1/chat/completions')))
})

test('listMemfwConversations uses titleSummarizer when provided', async () => {
  const execRunner = async (_bin, args) => {
    if (args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          sessions: [
            { session_id: 'sum-sess-1', app: 'antigravity', origin: 'interactive', turns: 88, project: 'outside-of-project', updated_at: '2026-12-16T01:00:00Z' }
          ]
        })
      }
    }
    if (args[1] === 'handoff') {
      return {
        stdout: JSON.stringify({
          system: {
            goal: '<USER_REQUEST>先看一下我的邮件里面 VPS 的情况</USER_REQUEST>',
            recent_turns: [{ role: 'assistant', text: '9小时 Homelab 稳态验收与 M5 权限修复' }]
          }
        })
      }
    }
    return { stdout: '{}' }
  }
  const res = await listMemfwConversations({
    projectHint: 'DemoApp',
    limit: 5,
    vaultRoot: '/tmp/fake-vault',
    execRunner,
    titleSummarizer: async () => ({ title: 'Homelab 巡检与 M5 权限修复', model: 'qwen4-35b' })
  })
  assert.equal(res.ok, true)
  assert.equal(res.sessions[0].title, 'Homelab 巡检与 M5 权限修复')
  assert.equal(res.sessions[0].titleModel, 'qwen4-35b')
})

test('getMemfwHandoff & showMemfwMemory reject bad IDs and return valid payload', async () => {
  const badH = await getMemfwHandoff({ sessionId: '../etc/passwd', execRunner: async () => ({ stdout: '' }) })
  assert.equal(badH.ok, false)
  const badS = await showMemfwMemory({ id: 'bad id!', execRunner: async () => ({ stdout: '' }) })
  assert.equal(badS.ok, false)

  const okH = await getMemfwHandoff({
    sessionId: 'sess_123456',
    vaultRoot: '/tmp/fake-vault',
    execRunner: async () => ({ stdout: '# Handoff\n- Next: finish memfw UI' })
  })
  assert.equal(okH.ok, true)
  assert.match(okH.markdown, /finish memfw UI/)
})

test('sa-mem passes pure-dispatcher guardrail and classifies cleanly', () => {
  assert.equal(validateDispatcherCommand('sa-mem search "DemoApp" -n 3').ok, true)
  assert.equal(validateDispatcherCommand('sa-mem propose --title "A" --body "B"').ok, true)
  const cls = classifyBashStep('sa-mem handoff sess_123')
  assert.equal(cls.isMem, true)
  assert.equal(cls.agentLabel, 'memfw')
  assert.match(cls.title, /交接包/)
})

test('v5.0 supervisor-chat closes full memfw loop: recall hydrate -> save -> handoff -> attention decision save', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v50-memfw-'))
  const storePath = path.join(tmpRoot, 'threads.json')
  const threadsBaseDir = path.join(tmpRoot, 'threads')
  const addedCalls = []

  let turn = 0
  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt-1', displayName: 'DemoApp · main', branch: 'main', path: tmpRoot }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    memfwRecaller: async () => ({
      ok: true,
      count: 1,
      items: [{ id: 'm1234567890', title: 'decision_v5', layer: 'current', excerpt: 'Hydrated body excerpt', body: 'Full hydrated body' }],
      block: '### memfw 相关长期记忆\n- **decision_v5**: Hydrated body excerpt'
    }),
    memfwBridge: {
      recall: async () => ({ ok: true, count: 1, items: [{ id: 'm1234567890', title: 'decision_v5', excerpt: 'ex', body: 'body' }], block: 'block' }),
      show: async ({ id }) => ({ ok: true, id, title: 'decision_v5', body: 'Full body text' }),
      add: async (payload) => {
        addedCalls.push(payload)
        return { ok: true, id: `newid${addedCalls.length}abcde`, title: payload.title, type: payload.type }
      },
      listConversations: async () => ({ ok: true, sessions: [{ sessionId: 'codex-sess-1', app: 'codex', project: 'DemoApp', turns: 8, matchedProject: true }] }),
      getHandoff: async () => ({ ok: true, sessionId: 'codex-sess-1', markdown: '# Previous Codex Progress\n- Built step 1' })
    },
    fetchImpl: async () => {
      turn += 1
      const payload =
        turn === 1
          ? JSON.stringify({ action: 'ask', question: '写入哪个 Vault？', options: ['A. fleet-vault', 'B. vault'], context: '测试决策落库' })
          : JSON.stringify({ action: 'reply', content: '已按 fleet-vault 完成闭环。' })
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: payload } }] })
      }
    }
  })

  try {
    // 1. Cross-App handoff creates new thread with redacted handoff in memory.md
    const ho = await mgr.handoffFromMemfw({ sessionId: 'codex-sess-1', app: 'codex', project: 'DemoApp' })
    assert.equal(ho.ok, true)
    const mem = mgr.readMemory(ho.threadId)
    assert.match(mem.content, /Previous Codex Progress/)

    // 2. Turn 1 triggers hydrated recall + Attention ask
    const sent = await mgr.sendMessage({ threadId: ho.threadId, text: '继续推进' })
    for (let i = 0; i < 40; i += 1) {
      if (!mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) break
      await new Promise((r) => setTimeout(r, 20))
    }
    const snap1 = mgr.getSnapshot(sent.threadId)
    const askMsg = snap1.activeThread.messages.at(-1)
    assert.equal(askMsg.status, 'awaiting_answer')
    assert.equal(askMsg.recalledMemories.length, 1)
    assert.equal(askMsg.recalledMemories[0].id, 'm1234567890')

    // 3. Answer Attention with saveToMemfw: true -> persists decision & finishes turn 2
    await mgr.answerAttention({ threadId: sent.threadId, answer: 'A. fleet-vault', saveToMemfw: true })
    for (let i = 0; i < 40; i += 1) {
      if (!mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(addedCalls.length, 1)
    assert.equal(addedCalls[0].type, 'decision')
    assert.match(addedCalls[0].body, /A\. fleet-vault/)

    // 4. Explicit human save of completed turn
    const snap2 = mgr.getSnapshot(sent.threadId)
    const doneMsg = snap2.activeThread.messages.at(-1)
    const saved = await mgr.saveToMemfw({
      threadId: sent.threadId,
      msgId: doneMsg.id,
      title: 'DemoApp 闭环完成',
      body: doneMsg.content,
      type: 'mission-outcome'
    })
    assert.equal(saved.ok, true)
    assert.equal(addedCalls.length, 2)
    assert.ok(mgr.getSnapshot(sent.threadId).activeThread.messages.at(-1).savedToMemfw)
  } finally {
    mgr.stop()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('memfw 0.8.3: classifyMemfwError, addMemfwMemory --privacy & tombstoned refusal, and auditMemfwPrivacy', async () => {
  // 1. Structured 0.8.3 error classification
  const tomb = classifyMemfwError('{"error": "tombstoned", "status": "tombstoned"}')
  assert.equal(tomb.errorCode, 'tombstoned')
  assert.equal(tomb.tombstoned, true)

  const unreadable = classifyMemfwError('error: vault_unreadable')
  assert.equal(unreadable.errorCode, 'vault_unreadable')

  const cfgErr = classifyMemfwError('config_error: privacy.missing_default_unified must be bool')
  assert.equal(cfgErr.errorCode, 'config_error')

  // 2. addMemfwMemory passes --privacy and detects tombstoned refusal
  const seenArgs = []
  const okAdd = await addMemfwMemory({
    title: 'Explicit privacy decision',
    body: 'Always tag shared architecture decisions explicitly.',
    type: 'decision',
    privacy: 'shared',
    execRunner: async (_bin, args) => {
      seenArgs.push(args)
      return { stdout: 'Added memory abc123def456' }
    }
  })
  assert.equal(okAdd.ok, true)
  assert.equal(okAdd.privacy, 'shared')
  assert.ok(seenArgs[0].includes('--privacy'))
  assert.equal(seenArgs[0][seenArgs[0].indexOf('--privacy') + 1], 'shared')

  const blockedAdd = await addMemfwMemory({
    title: 'Deleted memory content',
    body: 'Previously deleted secret decision text.',
    execRunner: async () => {
      return { stdout: '{"error": "tombstoned", "status": "tombstoned"}' }
    }
  })
  assert.equal(blockedAdd.ok, false)
  assert.equal(blockedAdd.tombstoned, true)
  assert.equal(blockedAdd.errorCode, 'tombstoned')

  // 3. auditMemfwPrivacy parses 0.8.3 JSON counts & degrades gracefully on older versions
  const auditOk = await auditMemfwPrivacy({
    execRunner: async (_bin, args) => {
      assert.deepEqual(args.slice(0, 2), ['privacy', 'audit'])
      return { stdout: JSON.stringify({ entries: { cli_recall: 0, fleet_recall: 2 } }) }
    }
  })
  assert.equal(auditOk.ok, true)
  assert.equal(auditOk.supported, true)
  assert.equal(auditOk.affectedCount, 2)

  const auditOld = await auditMemfwPrivacy({
    execRunner: async () => {
      throw new Error('No such command "audit"')
    }
  })
  assert.equal(auditOld.ok, true)
  assert.equal(auditOld.supported, false)
})

test('memfw 0.8.3: human-readable displayTitle, getMemfwHealth, getRelatedMemfwMemories, retrieval_health & --as-app orca', async () => {
  // 1. Slug title extracts readable Markdown H1 heading from body
  assert.equal(
    extractDisplayTitleFromMemory(
      'decision_conductor_superagent_assigns_20261112',
      '# Super-agent 派配置，Reviewer 兜底（N73）\n\n正文内容'
    ),
    'Super-agent 派配置，Reviewer 兜底（N73）'
  )
  assert.equal(extractDisplayTitleFromMemory('已有中文标题', '# 忽略'), '已有中文标题')

  // 2. getMemfwHealth aggregates version + status + privacy audit
  const health = await getMemfwHealth({
    execRunner: async (_bin, args) => {
      if (args[0] === '--version') return { stdout: 'memfw 0.8.3\n' }
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({
            memories: 1859,
            memory_documents: 386,
            change_event_documents: 1473,
            layers: { current: 1859 },
            tiers: { hot: 1859 },
            index_exists: true
          })
        }
      }
      if (args[0] === 'privacy' && args[1] === 'audit') {
        return { stdout: JSON.stringify({ entries: { cli_recall: 0, fleet_recall: 0 } }) }
      }
      throw new Error(`unexpected ${args.join(' ')}`)
    }
  })
  assert.equal(health.ok, true)
  assert.equal(health.version, '0.8.3')
  assert.equal(health.memoryDocuments, 386)
  assert.equal(health.changeEvents, 1473)
  assert.equal(health.privacyAudit.affectedCount, 0)

  // 3. recallHydratedMemories surfaces retrievalHealth, hydrated privacy, and readable title
  const recalled = await recallHydratedMemories({
    query: 'Super-agent',
    limit: 2,
    hydrateTop: 1,
    execRunner: async (_bin, args) => {
      if (args[0] === 'recall') {
        return {
          stdout: JSON.stringify({
            results: [{ id: 'f0266f732be9d', title: 'decision_conductor_superagent_assigns_20261112', layer: 'current', why: 'lexical', score: 0.016 }],
            retrieval_health: { mode: 'degraded', confidence: 'medium', reasons: ['keyword_only'], note: '降级提示', memory_documents: 386, change_event_documents: 1473 }
          })
        }
      }
      if (args[0] === 'show') {
        return {
          stdout: JSON.stringify({
            id: 'f0266f732be9d',
            title: 'decision_conductor_superagent_assigns_20261112',
            privacy: 'shared',
            body: '# Super-agent 派配置，Reviewer 兜底\n\n核心决定内容。'
          })
        }
      }
      return { stdout: '{}' }
    }
  })
  assert.equal(recalled.ok, true)
  assert.equal(recalled.items[0].title, 'Super-agent 派配置，Reviewer 兜底')
  assert.equal(recalled.items[0].privacy, 'shared')
  assert.equal(recalled.retrievalHealth.mode, 'degraded')

  // 4. getRelatedMemfwMemories parses related list & classifies related_unavailable
  const relOk = await getRelatedMemfwMemories({
    id: 'f0266f732be9d',
    execRunner: async () => ({
      stdout: JSON.stringify({
        memory_id: 'f0266f732be9d',
        related: [{ id: 'f9b33a2b714f8', title: 'decision_north_star', score: 0.88, evidence: ['tag'] }]
      })
    })
  })
  assert.equal(relOk.ok, true)
  assert.equal(relOk.related.length, 1)

  const relErr = await getRelatedMemfwMemories({
    id: 'f0266f732be9d',
    execRunner: async () => {
      throw new Error('error: related_unavailable')
    }
  })
  assert.equal(relErr.ok, false)
  assert.equal(relErr.errorCode, 'related_unavailable')

  // 5. conversations list & handoff pass --as-app orca & --with-archive-state
  const seenConvArgs = []
  const convs = await listMemfwConversations({
    limit: 2,
    hydrateTitles: false,
    execRunner: async (_bin, args) => {
      seenConvArgs.push(args)
      return {
        stdout: JSON.stringify({
          sessions: [{ session_id: 'sess-orca-1', app: 'claude', project: 'Demo', turns: 12, archived: true, updated_at: '2026-12-17T10:00:00Z' }]
        })
      }
    }
  })
  assert.equal(convs.ok, true)
  assert.ok(seenConvArgs[0].includes('--as-app'))
  assert.ok(seenConvArgs[0].includes('--with-archive-state'))
  assert.equal(convs.sessions[0].archived, true)
})
