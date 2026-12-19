import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  commitMemoryProposal,
  detectTrajectoryEvolutionProposals,
  loadHarnessProfile,
  readSkillContent,
  resolveDomainEffectivePolicy,
  saveHarnessProfile
} from '../worker/knowledge/index.mjs'
import {
  detectProbePairFromTurn,
  evaluateProbeContrast,
  loadRoutingExperience
} from '../worker/decision/index.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'
import { slimMessageForTransport } from '../worker/orchestrator/chat-store.mjs'

test('v9.9 Gap #1: per-domain Harness Profile propagates to ALL 5 SystemOne gates + FuguNano roleBindings & Gate 1/4 enforcement', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v99-gap1-'))
  const profilesDir = path.join(tmpDir, 'harness-profiles')
  try {
    saveHarnessProfile({
      domain: 'AlphaCN · main',
      systemPromptAddendum: 'NEVER touch prod DB migrations without explicit approval.',
      guardOverrides: {
        contextReadiness: 'enforce',
        guard: 'enforce',
        supervision: 'enforce', // must clamp to shadow
        grounding: 'enforce',
        memoryGate: 'enforce'
      },
      roleOverrides: { implement: 'claude', review: 'codex' },
      evidence: 'v9.9 integration test',
      profilesDir
    })

    const resolved = resolveDomainEffectivePolicy({
      worktreeName: 'AlphaCN · main',
      globalPolicy: {
        decisionHarness: {
          contextReadiness: 'off',
          guard: 'off',
          supervision: 'off',
          grounding: 'off',
          memoryGate: 'off'
        },
        roleBindings: { implement: 'codex', research: 'minimax' }
      },
      profilesDir
    })

    assert.equal(resolved.matched, true)
    assert.equal(resolved.domain, 'alphacn')
    assert.equal(resolved.effectivePolicy.decisionHarness.contextReadiness, 'enforce')
    assert.equal(resolved.effectivePolicy.decisionHarness.guard, 'enforce')
    assert.equal(resolved.effectivePolicy.decisionHarness.supervision, 'shadow') // clamped!
    assert.equal(resolved.effectivePolicy.decisionHarness.grounding, 'enforce')
    assert.equal(resolved.effectivePolicy.decisionHarness.memoryGate, 'enforce')
    assert.equal(resolved.effectivePolicy.roleBindings.implement, 'claude') // overridden
    assert.equal(resolved.effectivePolicy.roleBindings.review, 'codex') // overridden
    assert.equal(resolved.effectivePolicy.roleBindings.research, 'minimax') // inherited!
    assert.match(resolved.effectivePolicy.domainAddendum, /NEVER touch prod DB migrations/)

    // Unrelated project inherits global policy untouched
    const other = resolveDomainEffectivePolicy({
      worktreeName: 'OtherRepo · main',
      globalPolicy: {
        decisionHarness: { guard: 'shadow' },
        roleBindings: { implement: 'codex' }
      },
      profilesDir
    })
    assert.equal(other.matched, false)
    assert.equal(other.effectivePolicy.decisionHarness.guard, 'shadow')
    assert.equal(other.effectivePolicy.roleBindings.implement, 'codex')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v9.9 Gap #3: Runtime /probe contrastive scorer ranks Probe A vs Probe B via Decision Model, writes FuguNano ledger & survives transport slimming', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v99-gap3-'))
  const ledgerPath = path.join(tmpDir, 'routing-experience.jsonl')
  try {
    const fakeMsg = {
      id: 'm_probe_1',
      role: 'assistant',
      content: '对比完成，采用 Probe B。',
      createdAt: Date.now(),
      delegations: [
        {
          role: 'worker',
          title: 'Probe A 保守方案',
          agentId: 'codex',
          agentLabel: 'Codex',
          vendor: 'openai',
          status: 'done',
          elapsedMs: 18000,
          changedFiles: [{ path: 'a.mjs' }],
          output: 'Finished patch, 1 test failed: AssertionError expected true'
        },
        {
          role: 'worker',
          title: 'Probe B 领域专精方案',
          agentId: 'claude',
          agentLabel: 'Claude',
          vendor: 'anthropic',
          status: 'done',
          elapsedMs: 9200,
          changedFiles: [{ path: 'a.mjs' }, { path: 'b.mjs' }],
          output: 'All tests passed: 12 passed, 0 fail. Verified clean build.'
        }
      ]
    }

    const pair = detectProbePairFromTurn(fakeMsg, { userText: '/probe 对比两套解析方案' })
    assert.ok(pair)
    assert.equal(pair.probeA.testsPassed, false)
    assert.equal(pair.probeB.testsPassed, true)

    // 1. Deterministic scoring without Decision Model endpoint
    const det = await evaluateProbeContrast({
      ...pair,
      goal: '/probe 对比两套解析方案',
      repo: 'Conductor-dev',
      policy: { decisionBackend: 'local-bandit' },
      ledgerPath
    })
    assert.equal(det.winner, 'B')
    assert.equal(det.scorer, 'deterministic')
    assert.equal(det.ledgerRecorded, true)
    assert.ok(det.probeB.score > det.probeA.score)

    // Verify FuguNano routing experience ledger recorded the winning probe!
    const entries = loadRoutingExperience({ ledgerPath })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].agentId, 'claude')
    assert.equal(entries[0].ok, true)

    // 2. Decision Model local-http ranking override
    const dmRes = await evaluateProbeContrast({
      ...pair,
      goal: '/probe 对比两套解析方案',
      repo: 'Conductor-dev',
      policy: {
        decisionBackend: 'local-http',
        decisionEndpoint: 'http://127.0.0.1:8095',
        decisionModel: 'Qwen/Qwen3-4B'
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  winner: 'B',
                  confidence: 0.93,
                  reason: 'Probe B 全部单测通过且耗时减半'
                })
              }
            }
          ]
        })
      }),
      recordLedger: false
    })
    assert.equal(dmRes.winner, 'B')
    assert.equal(dmRes.scorer, 'decision-model')
    assert.equal(dmRes.confidence, 0.93)

    // 3. Transport slimming preserves probeComparison
    const slimmed = slimMessageForTransport({ ...fakeMsg, probeComparison: dmRes })
    assert.equal(slimmed.probeComparison?.winner, 'B')
    assert.equal(slimmed.probeComparison?.scorer, 'decision-model')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v9.9 Gap #2 + #4: Trajectory Auto-Evolution proposals + Unified 3-Target Confirmation Card (memfw + Skill Hub + Harness Profile + rollback)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v99-gap24-'))
  const hubDir = path.join(tmpDir, 'skill-hub')
  const profilesDir = path.join(tmpDir, 'harness-profiles')
  try {
    // Pre-seed v1 harness profile so v2 update has a rollback snapshot
    saveHarnessProfile({
      domain: 'conductor-dev',
      systemPromptAddendum: '- Baseline rule v1',
      profilesDir
    })

    // 1. Auto-detect strictly evidence-backed evolution proposals from real trajectory
    const autoProposals = detectTrajectoryEvolutionProposals({
      worktreeInfo: { displayName: 'Conductor-dev · main', path: tmpDir },
      userText: '/probe 对比修复策略',
      assistantMsg: {
        delegations: [
          { role: 'worker', title: '首次构建修复', agentId: 'codex', agentLabel: 'Codex', status: 'error', error: 'ERR_MODULE_NOT_FOUND: orchestrator/index.mjs' },
          { role: 'worker', title: '重试构建修复', agentId: 'claude', agentLabel: 'Claude', status: 'done', elapsedMs: 4200, output: '294/294 passed' }
        ],
        groundingCheck: { status: 'FAIL', groundedProb: 0.21, mode: 'enforce', revised: true }
      },
      probeComparison: {
        winner: 'B',
        confidence: 0.88,
        scorer: 'decision-model',
        reason: 'Probe B 单测全绿且改动更聚焦',
        probeA: { agentLabel: 'Codex', score: 0.41 },
        probeB: { agentLabel: 'Claude', score: 0.89 }
      }
    })
    assert.equal(autoProposals.length, 2)
    assert.equal(autoProposals[0].destination, 'skill')
    assert.ok(autoProposals[0].cue && autoProposals[0].evidence)
    assert.equal(autoProposals[1].destination, 'harness')
    assert.equal(autoProposals[1].domain, 'conductor-dev')

    // 2. Single confirmation card commits to ALL 3 destinations simultaneously (memfw + skill + harness)
    const memfwAdded = []
    const memfwDeleted = []
    const fakeBridge = {
      recall: async () => ({ ok: true, memories: [] }),
      add: async (args) => {
        const id = `mem99_${memfwAdded.length + 1}abcdef`
        memfwAdded.push({ ...args, id })
        return { ok: true, id, title: args.title, type: args.type }
      },
      delete: async ({ memoryId }) => {
        memfwDeleted.push(memoryId)
        return { ok: true, id: memoryId }
      }
    }

    const commitRes = await commitMemoryProposal({
      proposal: {
        id: 'mp_unified',
        items: [
          { id: 'i_mem', destination: 'memfw', title: '统一架构决定', body: '所有沉淀经同一张对话确认卡分流。', type: 'decision' },
          {
            id: 'i_skill',
            destination: 'skill',
            title: '模块路径导入规范',
            body: '导入 orchestrator 模块时使用具体文件名而非不存在的 index.mjs。',
            type: 'pitfall',
            cue: 'ERR_MODULE_NOT_FOUND on worker/orchestrator/index.mjs',
            evidence: 'v9.8 test run caught missing index.mjs; direct import passed 294/294'
          },
          {
            id: 'i_hp',
            destination: 'harness',
            title: '探针优胜策略',
            body: '本项目复杂重构优先采用 Probe B 模块化路径。',
            type: 'decision',
            domain: 'conductor-dev',
            evidence: 'Probe B 0.89 vs Probe A 0.41'
          }
        ]
      },
      vaultRoot: path.join(tmpDir, 'vault'),
      bridge: fakeBridge,
      hubDir,
      profilesDir,
      defaultDomain: 'conductor-dev',
      skillMemfwBin: null
    })

    assert.equal(commitRes.ok, true)
    assert.equal(commitRes.writtenCount, 3)
    assert.equal(commitRes.failedCount, 0)

    // Verify all 3 backends actually received their respective artifacts
    assert.equal(memfwAdded.length, 1)
    const skillRow = commitRes.results.find((r) => r.destination === 'skill')
    const skillDoc = readSkillContent({ skillId: skillRow.id, hubDir })
    assert.equal(skillDoc.ok, true)
    assert.match(skillDoc.content, /\*\*Evidence\*\*:/)

    const hpAfter = loadHarnessProfile({ domain: 'conductor-dev', profilesDir })
    assert.equal(hpAfter.version, 2)
    assert.match(hpAfter.systemPromptAddendum, /Baseline rule v1/)
    assert.match(hpAfter.systemPromptAddendum, /探针优胜策略/)

    // 3. End-to-end manager test: undoMemfwProposalItem rolls back harness AND deletes memfw!
    const chat = createSupervisorChatManager({
      storePath: path.join(tmpDir, 'threads.json'),
      threadsBaseDir: path.join(tmpDir, 'threads'),
      memfwVaultRoot: path.join(tmpDir, 'vault'),
      skillHubDir: hubDir,
      harnessProfilesDir: profilesDir,
      memfwBridge: fakeBridge,
      memfwRecaller: null,
      skillHubRecaller: null,
      diffStatReader: async () => '',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'reply',
                  content: '完成。',
                  memoryProposals: [
                    { destination: 'memfw', title: '确认测试记忆', body: '这是一条待撤销的测试记忆正文。', type: 'decision' },
                    { destination: 'harness', title: '测试项目规则', body: '追加测试规则用于验证一键回滚。', type: 'preference' }
                  ]
                })
              }
            }
          ]
        }),
        text: async () => ''
      }),
      superAgent: {
        getSnapshot: () => ({
          roster: [],
          worktrees: [{ id: 'ws-c', path: tmpDir, displayName: 'Conductor-dev · main' }],
          policy: { decisionHarness: { guard: 'off', supervision: 'off', grounding: 'off', memoryGate: 'off' } }
        })
      }
    })

    try {
      const sent = await chat.sendMessage({ text: '测试三目标确认与回滚' })
      let msg = null
      for (let i = 0; i < 60; i += 1) {
        const last = (chat.getSnapshot(sent.threadId).activeThread?.messages || []).slice(-1)[0]
        if (last?.role === 'assistant' && last.status === 'done') {
          msg = last
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(msg?.memoryProposal)
      const conf = await chat.confirmMemfwProposal({
        threadId: sent.threadId,
        msgId: msg.id,
        proposalId: msg.memoryProposal.id
      })
      assert.equal(conf.ok, true)
      assert.equal(conf.writtenCount, 2)

      const hpItem = conf.results.find((r) => r.destination === 'harness')
      assert.equal(hpItem.canRollback, true)
      const hpRolled = await chat.undoMemfwProposalItem({
        threadId: sent.threadId,
        msgId: msg.id,
        proposalId: msg.memoryProposal.id,
        memoryId: hpItem.id
      })
      assert.equal(hpRolled.ok, true)
      const hpRestored = loadHarnessProfile({ domain: 'conductor-dev', profilesDir })
      assert.doesNotMatch(hpRestored.systemPromptAddendum, /测试项目规则/)

      const memItem = conf.results.find((r) => r.destination === 'memfw')
      const memUndone = await chat.undoMemfwProposalItem({
        threadId: sent.threadId,
        msgId: msg.id,
        proposalId: msg.memoryProposal.id,
        memoryId: memItem.id
      })
      assert.equal(memUndone.ok, true)
      assert.ok(memfwDeleted.includes(memItem.id))
    } finally {
      chat.stop?.()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
