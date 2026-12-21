import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  assembleFuguTeam,
  getPairExperienceSnapshot,
  loadPairExperience,
  makePairKey,
  recordPairExperience,
  summarizePairExperience
} from '../worker/decision/index.mjs'
import {
  createMemoryProposalHandlers,
  extractMarkdownSuggestedMemoryProposals,
  shouldSuggestAutoRefine
} from '../worker/knowledge/index.mjs'
import {
  buildAsyncWakeupPromptAndFact,
  buildEndOfRunManifestBlock,
  collectGroundingFacts
} from '../worker/orchestrator/chat-routing-helpers.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-v111-'))
}

test('v11.1 MemFW fallback: extractMarkdownSuggestedMemoryProposals parses ## 5. 建议沉淀（可选） bullets into proposal cards', () => {
  const replyMarkdown = [
    '## 4. 遗留风险与待拍板项',
    '- main 领先 origin 8 个提交。',
    '',
    '## 5. 建议沉淀（可选）',
    '',
    '- `memfw` 基准/门禁报告：本机延迟门禁结论必须同时报「本地 1/80 + CI 3/80 合计 4 处、4 臂各一次」的完整计数，漏掉 push 运行会把「4 处」写成「2 处」，导致口径自伤。',
    '- 文档守卫既有红点 `reports/coverage-baseline-0.8.7.md`（22 处路径命中）属历史遗留，建议单独开一条清理项，否则每次报告类改动的验证退出码都会是 1。'
  ].join('\n')

  const items = extractMarkdownSuggestedMemoryProposals(replyMarkdown, { worktreeName: 'memfw · main' })
  assert.equal(items.length, 2)
  assert.match(items[0].title, /memfw 基准\/门禁报告/)
  assert.match(items[0].body, /本地 1\/80 \+ CI 3\/80/)
  assert.equal(items[0].type, 'pitfall')
  assert.equal(items[0].destination, 'memfw')
  assert.match(items[1].body, /coverage-baseline-0\.8\.7\.md/)
  assert.equal(items[1].type, 'pitfall')
})

test('v11.1 MemFW integration: attachTurnMemoryProposals automatically stages MemoryProposalCard from reply markdown when JSON memoryProposals is omitted', async () => {
  const tmpDir = makeTmpDir()
  try {
    const events = []
    const thread = { id: 'st_v111_mem', worktreeName: 'memfw · main', worktreePath: tmpDir, messages: [] }
    const assistantMsg = { id: 'm_a_1', role: 'assistant', delegations: [] }
    const handlers = createMemoryProposalHandlers({
      memfwVaultRoot: path.join(tmpDir, 'vault'),
      bridge: {
        recall: async () => ({ ok: true, memories: [] }),
        add: async () => ({ ok: true, id: 'mem_1' }),
        supersede: async () => ({ ok: true, id: 'mem_2' })
      },
      getThreads: () => [thread],
      getPolicy: () => ({}),
      recordThreadEvent: (_tid, ev) => events.push(ev),
      persistAndNotify: () => {},
      getSnapshot: () => ({})
    })

    const replyText = [
      '## 5. 建议沉淀（可选）',
      '- `memfw` 基准/门禁报告：本机延迟门禁结论必须同时报「本地 1/80 + CI 3/80 合计 4 处、4 臂各一次」的完整计数，漏掉 push 运行会把「4 处」写成「2 处」，导致口径自伤。'
    ].join('\n')

    const bundle = await handlers.attachTurnMemoryProposals({
      thread,
      assistantMsg,
      worktreeInfo: { displayName: 'memfw · main', path: tmpDir },
      scratchDir: tmpDir,
      brainProposals: [],
      replyContent: replyText,
      userText: '汇总结果',
      harnessCfg: { memoryGate: 'off' },
      policy: {}
    })

    assert.ok(bundle && bundle.items.length === 1)
    assert.equal(bundle.source, 'brain_markdown_suggested')
    assert.equal(assistantMsg.memoryProposal.items.length, 1)
    assert.equal(events.some((e) => e.type === 'memory.proposal_staged'), true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v11.1 Pair Experience Flywheel: recordPairExperience & assembleFuguTeam self-iterate toward higher-utility cross-vendor reviewers', () => {
  const tmpDir = makeTmpDir()
  try {
    const pairPath = path.join(tmpDir, 'pair-experience.jsonl')
    assert.equal(makePairKey('claude', 'minimax-m3', { implementEffort: 'high', reviewEffort: 'low' }), 'claude@high__minimax-m3@low')

    // Record 4 strong outcomes for (claude x minimax-m3) and 4 weak/failed outcomes for (claude x codex)
    for (let i = 0; i < 4; i += 1) {
      const r1 = recordPairExperience({
        implementAgent: 'claude',
        implementVendor: 'anthropic',
        reviewAgent: 'minimax-m3',
        reviewVendor: 'minimax',
        repo: 'memfw',
        reviewVerdict: 'approved',
        finalVerifyPassed: true,
        elapsedMs: 120_000,
        failoverCount: 0,
        pairLedgerPath: pairPath
      })
      assert.equal(r1.ok, true)

      const r2 = recordPairExperience({
        implementAgent: 'claude',
        implementVendor: 'anthropic',
        reviewAgent: 'codex',
        reviewVendor: 'openai',
        repo: 'memfw',
        reviewVerdict: 'unknown',
        finalVerifyPassed: false,
        reworkRounds: 3,
        failoverCount: 2,
        elapsedMs: 1_500_000,
        pairLedgerPath: pairPath
      })
      assert.equal(r2.ok, true)
    }

    const loaded = loadPairExperience({ pairLedgerPath: pairPath })
    assert.equal(loaded.length, 8)
    const summary = summarizePairExperience(loaded, { implementAgent: 'claude', repo: 'memfw' })
    assert.equal(summary[0].reviewAgent, 'minimax-m3')
    assert.ok(summary[0].posteriorMean > summary[1].posteriorMean)

    const snap = getPairExperienceSnapshot({ pairLedgerPath: pairPath, repo: 'memfw' })
    assert.equal(snap.sampleCount, 8)
    assert.equal(snap.topPairs[0].reviewAgent, 'minimax-m3')

    const roster = [
      { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, cloudOnly: false, remainingPct: 80 },
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, cloudOnly: false, remainingPct: 90 },
      { id: 'minimax-m3', label: 'MiniMax', vendor: 'minimax', available: true, depleted: false, cloudOnly: false, remainingPct: 75 }
    ]
    const team = assembleFuguTeam({
      role: 'implement',
      implementerAgent: roster[0],
      roster,
      policy: {},
      repo: 'memfw',
      ledgerPath: path.join(tmpDir, 'routing.jsonl'),
      playbookPath: path.join(tmpDir, 'playbook.json'),
      pairLedgerPath: pairPath
    })
    assert.equal(team.crossVendorSatisfied, true)
    assert.equal(team.reviewer.agentId, 'minimax-m3')
    assert.equal(team.pairAuthority, 'pair-experience-flywheel')
    assert.ok(team.pairScore > 0.75)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v11.1 Short control replies & grounding logPath fallback + explicit memoryProposals schema', () => {
  // Short Chinese go-ahead phrases should NOT trigger auto-refine
  assert.equal(shouldSuggestAutoRefine('可以了，开始做吧。'), false)
  assert.equal(shouldSuggestAutoRefine('开始吧'), false)
  assert.equal(shouldSuggestAutoRefine('好了'), false)
  assert.equal(shouldSuggestAutoRefine('重构调度器并补单测'), true)

  // End-of-Run manifest explicitly instructs JSON memoryProposals schema
  const manifest = buildEndOfRunManifestBlock({
    messages: [
      {
        role: 'assistant',
        delegations: [{ key: 'fh_1', role: 'worker', status: 'done', title: 'P0-1', agentId: 'claude', elapsedMs: 60000 }]
      }
    ]
  })
  assert.match(manifest, /"memoryProposals":/)

  // Grounding falls back to logPath when outputFilePath is absent
  const tmpDir = makeTmpDir()
  try {
    const logFile = path.join(tmpDir, 'step-1.log')
    fs.writeFileSync(logFile, 'LOG_EVIDENCE_MARKER: verified 1/80 local and 3/80 CI total 4 breaches.\n'.repeat(20), 'utf8')
    const { wakeupFact } = buildAsyncWakeupPromptAndFact({
      job: {
        id: 'job_log_only',
        status: 'done',
        pill: { title: 'P0-1 报告', agentId: 'claude', output: '简短摘要', logPath: logFile, elapsedMs: 360000 }
      },
      res: { exitCode: 0 }
    })
    assert.equal(wakeupFact.logPath, logFile)
    const facts = collectGroundingFacts({
      id: 'm_log',
      isAsyncWakeup: true,
      _wakeupFact: { ...wakeupFact, outputTail: 'stub' },
      delegations: []
    })
    assert.match(facts[0].outputTail, /LOG_EVIDENCE_MARKER/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
