/**
 * tests/v110-blackboard-aoci-refiner.test.mjs — Conductor v11.0 Knowledge Domain Tests
 *
 * Covers:
 * 1. Cross-Worktree Shared Session Blackboard (`session-blackboard.mjs`)
 * 2. Zero-Coupling AOCI-CODE + CodeGraph Capability Adapter (`aoci-adapter.mjs`)
 * 3. AlphaCN-Aligned Pre-Send Prompt Refiner & Emergent Personal Profile (`prompt-refiner.mjs`)
 * 4. Barrel re-exports (`worker/knowledge/index.mjs`, `worker/index.mjs`)
 * 5. `bin/sa-mem` CLI (`board-put`, `board-list`, `board-brief`, `board-claim`)
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../worker/index.mjs'
import * as knowledge from '../worker/knowledge/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const SA_MEM_BIN = path.join(PLUGIN_ROOT, 'bin', 'sa-mem')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. Session Blackboard Tests
// ═══════════════════════════════════════════════════════════════════════════════

test('session-blackboard: atomic 0600 storage, kind+key deduplication, and path sanitization', () => {
  const baseDir = makeTempDir('bb-store-')
  try {
    const bbPath = knowledge.getBlackboardPath('../evil/thread 01', baseDir)
    assert.ok(bbPath.startsWith(baseDir), 'threadId must not escape baseDir')
    assert.ok(bbPath.endsWith('blackboard.json'))

    const r1 = knowledge.upsertBlackboardEntry(
      'thr-alpha',
      {
        kind: 'finding',
        key: 'race-condition',
        summary: 'Initial summary',
        detail: 'First detail',
        author: 'worker-a',
        commitSha: 'aaaa1111',
        paths: ['worker/knowledge/okf-engine.mjs']
      },
      { baseDir }
    )
    assert.equal(r1.ok, true)
    assert.equal(r1.totalCount, 1)

    const stat = fs.statSync(r1.path)
    assert.equal(stat.mode & 0o777, 0o600, 'blackboard.json must be private 0600')

    // Upsert with same kind + key deduplicates and preserves id
    const r2 = knowledge.upsertBlackboardEntry(
      'thr-alpha',
      {
        kind: 'finding',
        key: 'race-condition',
        summary: 'Updated summary',
        detail: 'Updated detail',
        author: 'worker-b',
        commitSha: 'bbbb2222',
        paths: ['worker/knowledge/okf-engine.mjs', 'worker/knowledge/index.mjs']
      },
      { baseDir }
    )
    assert.equal(r2.totalCount, 1)
    assert.equal(r2.entry.id, r1.entry.id)
    assert.equal(r2.entry.summary, 'Updated summary')
    assert.equal(r2.entry.author, 'worker-b')
    assert.deepEqual(r2.entry.paths, ['worker/knowledge/okf-engine.mjs', 'worker/knowledge/index.mjs'])

    // Different kind with same key stays distinct
    const r3 = knowledge.upsertBlackboardEntry(
      'thr-alpha',
      {
        kind: 'plan_node',
        key: 'race-condition',
        summary: 'Plan to fix race',
        author: 'architect'
      },
      { baseDir }
    )
    assert.equal(r3.totalCount, 2)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('session-blackboard: caps at 120 entries and evicts resolved/stale first', () => {
  const baseDir = makeTempDir('bb-cap-')
  try {
    knowledge.upsertBlackboardEntry(
      'thr-cap',
      { kind: 'env_fact', key: 'node-version', summary: 'Node 22 LTS', detail: 'Pinned runtime' },
      { baseDir }
    )
    for (let i = 0; i < 130; i += 1) {
      knowledge.upsertBlackboardEntry(
        'thr-cap',
        {
          kind: 'finding',
          key: `item-${i}`,
          summary: `Finding ${i}`,
          status: i < 20 ? 'resolved' : 'active'
        },
        { baseDir }
      )
    }
    const board = knowledge.readSessionBlackboard('thr-cap', { baseDir })
    assert.equal(board.entries.length, 120)
    assert.ok(
      board.entries.some((e) => e.kind === 'env_fact' && e.key === 'node-version'),
      'env_fact should be retained over resolved findings during eviction'
    )
    assert.ok(
      board.entries.some((e) => e.key === 'item-129'),
      'latest upserted entry must be retained'
    )
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('session-blackboard: read-view staleness vs persistent markStaleBlackboardEntries', () => {
  const baseDir = makeTempDir('bb-stale-')
  try {
    knowledge.upsertBlackboardEntry(
      'thr-stale',
      { kind: 'repo_fact', key: 'barrel-shape', summary: '5 domains', commitSha: 'sha_old', paths: ['worker/index.mjs'] },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-stale',
      { kind: 'finding', key: 'bug-x', summary: 'Found bug', commitSha: 'sha_old', paths: ['worker/main.mjs'] },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-stale',
      { kind: 'env_fact', key: 'os-env', summary: 'macOS arm64', commitSha: 'sha_old' },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-stale',
      { kind: 'claim_lock', key: 'lock-1', summary: 'Owns a.mjs', commitSha: 'sha_old', paths: ['a.mjs'] },
      { baseDir }
    )

    // View-only staleness check does not mutate disk
    const view = knowledge.readSessionBlackboard('thr-stale', { baseDir, currentHead: 'sha_new' })
    const byKey = new Map(view.entries.map((e) => [e.key, e]))
    assert.equal(byKey.get('barrel-shape').status, 'stale')
    assert.equal(byKey.get('bug-x').status, 'stale')
    assert.equal(byKey.get('os-env').status, 'active', 'env_fact must not auto-stale on HEAD change')
    assert.equal(byKey.get('lock-1').status, 'active', 'claim_lock must not auto-stale on HEAD change')

    const onDiskBefore = knowledge.readSessionBlackboard('thr-stale', { baseDir })
    assert.equal(onDiskBefore.entries.find((e) => e.key === 'barrel-shape').status, 'active')

    // Persistent markStaleBlackboardEntries mutates disk
    const marked = knowledge.markStaleBlackboardEntries('thr-stale', 'sha_new', { baseDir })
    assert.equal(marked.markedCount, 2)
    const onDiskAfter = knowledge.readSessionBlackboard('thr-stale', { baseDir })
    assert.equal(onDiskAfter.entries.find((e) => e.key === 'barrel-shape').status, 'stale')
    assert.equal(onDiskAfter.entries.find((e) => e.key === 'bug-x').status, 'stale')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('session-blackboard: compileBlackboardBrief graded L2/L1/L0 ordering, budget, and writeBlackboardBriefFile 0600', () => {
  const baseDir = makeTempDir('bb-brief-')
  const scratchDir = makeTempDir('bb-scratch-')
  try {
    knowledge.upsertBlackboardEntry(
      'thr-brief',
      { kind: 'env_fact', key: 'isolated-home', summary: 'Use mktemp HOME', detail: 'Never touch real vault' },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-brief',
      { kind: 'claim_lock', key: 'lock-kn', summary: 'kn owns knowledge/', detail: 'Exclusive edit lock', paths: ['worker/knowledge/index.mjs'] },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-brief',
      {
        kind: 'finding',
        key: 'target-match',
        summary: 'Matched finding',
        detail: 'DEEP_L2_DETAIL_VISIBLE',
        commitSha: 'head_1',
        paths: ['worker/knowledge/session-blackboard.mjs']
      },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-brief',
      {
        kind: 'plan_node',
        key: 'sibling-plan',
        summary: 'Sibling UI work',
        detail: 'SIBLING_DETAIL_HIDDEN_IN_L1',
        commitSha: 'head_1',
        paths: ['editor/src/App.tsx']
      },
      { baseDir }
    )
    knowledge.upsertBlackboardEntry(
      'thr-brief',
      {
        kind: 'repo_fact',
        key: 'old-fact',
        summary: 'Old commit fact',
        detail: 'STALE_DETAIL_HIDDEN_IN_L0',
        commitSha: 'head_0',
        paths: ['worker/old.mjs']
      },
      { baseDir }
    )

    const brief = knowledge.compileBlackboardBrief({
      threadId: 'thr-brief',
      baseDir,
      role: 'build',
      targetPaths: ['worker/knowledge/session-blackboard.mjs'],
      currentHead: 'head_1',
      maxChars: 2800
    })

    assert.equal(brief.entryCount, 5)
    assert.equal(brief.staleCount, 1)
    assert.ok(brief.text.includes('Never touch real vault'), 'L2 env_fact detail included')
    assert.ok(brief.text.includes('Exclusive edit lock'), 'L2 claim_lock detail included')
    assert.ok(brief.text.includes('DEEP_L2_DETAIL_VISIBLE'), 'L2 target-matched detail included')
    assert.ok(brief.text.includes('Sibling UI work'), 'L1 sibling summary included')
    assert.equal(brief.text.includes('SIBLING_DETAIL_HIDDEN_IN_L1'), false, 'L1 hides verbose sibling detail')
    assert.ok(brief.text.includes('[stale][repo_fact] old-fact'), 'L0 stale one-liner included')
    assert.equal(brief.text.includes('STALE_DETAIL_HIDDEN_IN_L0'), false, 'L0 hides stale detail')

    // Verify stable canonical section ordering
    const idxEnv = brief.text.indexOf('## Environment & Runtime Facts (L2)')
    const idxLock = brief.text.indexOf('## Active Claim Locks (L2)')
    const idxMatch = brief.text.indexOf('## Target-Matched Context (L2)')
    const idxSib = brief.text.indexOf('## Sibling Findings & Plan Nodes (L1)')
    const idxStale = brief.text.indexOf('## Stale / Historical Entries (L0)')
    assert.ok(idxEnv > 0 && idxEnv < idxLock && idxLock < idxMatch && idxMatch < idxSib && idxSib < idxStale)

    // Tight maxChars budget respected
    const tight = knowledge.compileBlackboardBrief({
      threadId: 'thr-brief',
      baseDir,
      targetPaths: ['worker/knowledge/session-blackboard.mjs'],
      currentHead: 'head_1',
      maxChars: 360
    })
    assert.ok(tight.text.length <= 360)

    const briefFile = knowledge.writeBlackboardBriefFile('thr-brief', brief.text, { scratchDir })
    assert.equal(path.basename(briefFile), '.sa-blackboard-brief.md')
    assert.equal(fs.statSync(briefFile).mode & 0o777, 0o600)
    assert.ok(fs.readFileSync(briefFile, 'utf8').includes('DEEP_L2_DETAIL_VISIBLE'))
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// 2. AOCI-CODE + CodeGraph Adapter Tests
// ═══════════════════════════════════════════════════════════════════════════════

test('aoci-adapter: detects AOCI + CodeGraph, parses FRAS read-only, and formats guard brief', () => {
  const repoDir = makeTempDir('aoci-repo-')
  const emptyRepo = makeTempDir('aoci-empty-')
  try {
    // Empty repo
    const emptyCaps = knowledge.detectRepoIntelligenceCapabilities(emptyRepo)
    assert.equal(emptyCaps.hasAoci, false)
    assert.equal(emptyCaps.hasCodeGraph, false)
    assert.equal(emptyCaps.aociEntryCount, 0)
    assert.equal(knowledge.formatRepoCapabilitiesBrief(emptyCaps), '')

    // Populated repo with aoci.txt, aoci.code.txt, and .codegraph/
    fs.writeFileSync(path.join(repoDir, 'aoci.txt'), '# Root AOCI index\n', 'utf8')
    fs.writeFileSync(
      path.join(repoDir, 'aoci.code.txt'),
      [
        '# Comment line',
        'worker/main.mjs[ENTRY]: F:Plugin worker entrypoint | R:Bootstraps domains | A:createWorkerRuntime | S:RPC handlers',
        'worker/knowledge/session-blackboard.mjs[CORE]: F:Shared blackboard store | R:Cross-worktree coordination | A:compileBlackboardBrief | S:blackboard.json',
        'worker/knowledge/prompt-refiner.mjs[SERVICE]: F:Prompt refiner | R:Pre-send expansion | A:refinePromptDraft | S:personal-profile.json',
        'tests/sample.test.mjs[TEST]: F:Unit tests | R:Regression suite | A:node:test | S:assertions'
      ].join('\n'),
      'utf8'
    )
    fs.mkdirSync(path.join(repoDir, '.codegraph'), { recursive: true })

    const caps = knowledge.detectRepoIntelligenceCapabilities(repoDir)
    assert.equal(caps.hasAoci, true)
    assert.equal(caps.hasCodeGraph, true)
    assert.equal(caps.aociEntryCount, 4)
    assert.ok(caps.aociRootPath.endsWith('aoci.txt'))
    assert.ok(caps.aociCodePath.endsWith('aoci.code.txt'))
    assert.ok(caps.codeGraphDir.endsWith('.codegraph'))
    assert.ok(caps.summaryLine.includes('AOCI-CODE (4 entries)'))
    assert.ok(caps.summaryLine.includes('CodeGraph'))

    // Empty targetPaths -> highest importance first (ENTRY > CORE > SERVICE > TEST)
    const topAll = knowledge.lookupAociEntries(repoDir, [], { maxEntries: 3 })
    assert.equal(topAll.length, 3)
    assert.equal(topAll[0].file, 'worker/main.mjs')
    assert.equal(topAll[1].file, 'worker/knowledge/session-blackboard.mjs')

    // Specific targetPaths -> exact/prefix match prioritized
    const matched = knowledge.lookupAociEntries(repoDir, ['worker/knowledge/prompt-refiner.mjs'], { maxEntries: 2 })
    assert.equal(matched[0].file, 'worker/knowledge/prompt-refiner.mjs')
    assert.equal(matched[0].tag, 'SERVICE')
    assert.equal(matched[0].F, 'Prompt refiner')
    assert.equal(matched[0].A, 'refinePromptDraft')

    // Brief instructs reading first and NEVER editing aoci.*.txt in parallel worktrees
    const brief = knowledge.formatRepoCapabilitiesBrief(caps, matched)
    assert.ok(brief.includes('aoci.txt'))
    assert.ok(brief.includes('NEVER edit'))
    assert.ok(brief.includes('aoci.*.txt'))
    assert.ok(brief.includes('codegraph explore'))
    assert.ok(brief.includes('worker/knowledge/prompt-refiner.mjs'))
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
    fs.rmSync(emptyRepo, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Prompt Refiner & Emergent Personal Profile Tests
// ═══════════════════════════════════════════════════════════════════════════════

test('prompt-refiner: shouldSuggestAutoRefine filters control replies, slash cmds, multiline & long prompts', () => {
  assert.equal(knowledge.SHORT_PROMPT_AUTO_THRESHOLD, 64)
  assert.ok(Array.isArray(knowledge.DEFAULT_DEV_DIMENSIONS) && knowledge.DEFAULT_DEV_DIMENSIONS.length >= 4)

  // Should NOT suggest
  for (const skip of [
    '',
    '   ',
    'hi',
    '/probe test',
    '好',
    '好的！',
    '可以',
    '继续',
    '确认',
    '全部按默认',
    'ok',
    'YES!',
    'go',
    'stop',
    '第一行\n第二行',
    '## 已经结构化的标题',
    '- 已经是列表项',
    'a'.repeat(65),
    '这是一段超过六十四字符的非常详细而且具体的需求说明文本，用来验证长度超过阈值时不会自动弹出短句优化卡片，避免打扰已经写清楚需求的用户。'
  ]) {
    assert.equal(knowledge.shouldSuggestAutoRefine(skip), false, `expected false for: ${JSON.stringify(skip)}`)
  }

  // Should suggest for brief colloquial engineering prompts (3..64 chars)
  for (const trigger of ['修一下黑板并发写冲突', '给 RightRail 加实时日志滚动', 'fix timeout in scheduler', 'x'.repeat(64)]) {
    assert.equal(knowledge.shouldSuggestAutoRefine(trigger), true, `expected true for: ${JSON.stringify(trigger)}`)
  }
})

test('prompt-refiner: pure composeRefinedPrompt, zero-preset profile learning, and LLM fail-open', async () => {
  const tmpDir = makeTempDir('refiner-prof-')
  const profilePath = path.join(tmpDir, 'personal-profile.json')
  try {
    // Blank canvas on first read (zero presets)
    const blank = knowledge.readPersonalProfile(profilePath)
    assert.equal(blank.totalCommits, 0)
    assert.deepEqual(blank.dimensionWeights, {})
    assert.deepEqual(blank.customDimensions, [])

    // Pure composeRefinedPrompt filters unchecked dimensions
    const composed = knowledge.composeRefinedPrompt({
      originalPrompt: '修复黑板写入竞态',
      intentLabel: '故障排查与修复',
      targetModules: ['worker/knowledge/session-blackboard.mjs'],
      dimensions: [
        { id: 'a', label: '边界条件与容错策略', detail: '原子写入', checked: true },
        { id: 'b', label: '忽略的维度', detail: '不应出现', checked: false }
      ],
      clarifyingAssumptions: ['不修改长期 memfw'],
      repoSummary: 'Repo intelligence: AOCI-CODE (4 entries)'
    })
    assert.ok(composed.includes('修复黑板写入竞态'))
    assert.ok(composed.includes('边界条件与容错策略'))
    assert.equal(composed.includes('忽略的维度'), false)
    assert.ok(composed.includes('AOCI-CODE'))

    // Record user preference commits -> atomic 0600 save
    knowledge.recordProfileCommit({
      selectedDimensions: ['验证方式与回归测试'],
      removedDimensions: ['架构约束与接口兼容'],
      addedDimensions: ['严格零外部依赖'],
      action: 'confirm',
      profilePath
    })
    const savedStat = fs.statSync(profilePath)
    assert.equal(savedStat.mode & 0o777, 0o600)

    const learned = knowledge.readPersonalProfile(profilePath)
    assert.equal(learned.totalCommits, 1)
    assert.equal(learned.confirmCount, 1)
    assert.equal(learned.customDimensions[0].label, '严格零外部依赖')

    // Deterministic baseline applies learned profile automatically
    const resBaseline = await knowledge.refinePromptDraft({
      rawText: '优化 worker/knowledge/session-blackboard.mjs 的压缩',
      personalProfile: learned,
      repoCapabilities: { hasAoci: true, hasCodeGraph: true, summaryLine: 'Repo intelligence: AOCI-CODE + CodeGraph' }
    })
    assert.equal(resBaseline.ok, true)
    assert.equal(resBaseline.meta.usedLlm, false)
    assert.equal(resBaseline.meta.hasAoci, true)
    assert.equal(resBaseline.meta.hasCodeGraph, true)
    assert.ok(resBaseline.draft.targetModules.includes('worker/knowledge/session-blackboard.mjs'))
    assert.equal(
      resBaseline.draft.dimensions.find((d) => d.label === '架构约束与接口兼容').checked,
      false,
      'learned removed dimension should default to unchecked'
    )
    assert.ok(
      resBaseline.draft.dimensions.some((d) => d.label === '严格零外部依赖' && d.checked),
      'learned custom dimension should be auto-injected'
    )

    // Failing callLlm fails open seamlessly to deterministic baseline
    const resFailOpen = await knowledge.refinePromptDraft({
      rawText: '加一个缓存机制',
      personalProfile: blank,
      callLlm: async () => {
        throw new Error('simulated timeout')
      }
    })
    assert.equal(resFailOpen.ok, true)
    assert.equal(resFailOpen.meta.usedLlm, false)
    assert.ok(resFailOpen.draft.expandedPrompt.includes('加一个缓存机制'))

    // Working callLlm enhances draft cleanly
    const resLlm = await knowledge.refinePromptDraft({
      rawText: '修一下日志断行',
      tweakInstruction: '重点看流式事件合并',
      personalProfile: blank,
      callLlm: async () =>
        '```json\n{"intentLabel":"流式日志修复","targetModules":["worker/runtime/cli-runner.mjs"],"clarifyingAssumptions":["保留实时心跳"]}\n```'
    })
    assert.equal(resLlm.ok, true)
    assert.equal(resLlm.meta.usedLlm, true)
    assert.equal(resLlm.draft.intentLabel, '流式日志修复')
    assert.deepEqual(resLlm.draft.targetModules, ['worker/runtime/cli-runner.mjs'])
    assert.ok(resLlm.draft.expandedPrompt.includes('保留实时心跳'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// 4. Barrel Re-exports & `bin/sa-mem` CLI Tests
// ═══════════════════════════════════════════════════════════════════════════════

test('worker/knowledge/index.mjs and worker/index.mjs expose all v11.0 APIs', () => {
  const requiredFns = [
    'getBlackboardPath',
    'readSessionBlackboard',
    'upsertBlackboardEntry',
    'markStaleBlackboardEntries',
    'compileBlackboardBrief',
    'writeBlackboardBriefFile',
    'detectRepoIntelligenceCapabilities',
    'lookupAociEntries',
    'formatRepoCapabilitiesBrief',
    'shouldSuggestAutoRefine',
    'composeRefinedPrompt',
    'readPersonalProfile',
    'savePersonalProfile',
    'recordProfileCommit',
    'refinePromptDraft'
  ]
  for (const name of requiredFns) {
    assert.equal(typeof knowledge[name], 'function', `knowledge.${name} missing`)
    assert.equal(typeof backend.knowledge[name], 'function', `backend.knowledge.${name} missing`)
    assert.equal(typeof backend[name], 'function', `backend.${name} missing`)
  }
  assert.equal(backend.SHORT_PROMPT_AUTO_THRESHOLD, 64)
  assert.ok(Array.isArray(backend.DEFAULT_DEV_DIMENSIONS))
})

test('bin/sa-mem supports board-put, board-list, board-brief, and board-claim in isolated env', () => {
  const tmpBase = makeTempDir('samem-board-')
  const tmpScratch = makeTempDir('samem-scratch-')
  const env = {
    ...process.env,
    SA_BLACKBOARD_DIR: tmpBase,
    SA_THREAD_ID: 'cli-thread-1',
    SA_WORKER_ID: 'worker-cli',
    SA_SCRATCH_DIR: tmpScratch
  }
  try {
    const putOut = execFileSync(
      process.execPath,
      [
        SA_MEM_BIN,
        'board-put',
        '--kind',
        'finding',
        '--key',
        'cli-finding',
        '--summary',
        'Found edge case',
        '--detail',
        'Detailed explanation for target path',
        '--paths',
        'worker/knowledge/index.mjs',
        '--commit',
        'abc1234',
        '--json'
      ],
      { env, encoding: 'utf8' }
    )
    const putJson = JSON.parse(putOut)
    assert.equal(putJson.ok, true)
    assert.equal(putJson.entry.key, 'cli-finding')

    const claimOut = execFileSync(
      process.execPath,
      [SA_MEM_BIN, 'board-claim', '--paths', 'worker/knowledge/aoci-adapter.mjs', '--json'],
      { env, encoding: 'utf8' }
    )
    const claimJson = JSON.parse(claimOut)
    assert.equal(claimJson.ok, true)
    assert.equal(claimJson.entry.kind, 'claim_lock')

    const listOut = execFileSync(
      process.execPath,
      [SA_MEM_BIN, 'board-list', '--head', 'def5678', '--json'],
      { env, encoding: 'utf8' }
    )
    const listJson = JSON.parse(listOut)
    assert.equal(listJson.entries.length, 2)
    assert.equal(listJson.entries.find((e) => e.key === 'cli-finding').status, 'stale')
    assert.equal(listJson.entries.find((e) => e.kind === 'claim_lock').status, 'active')

    const briefOut = execFileSync(
      process.execPath,
      [SA_MEM_BIN, 'board-brief', '--role', 'build', '--paths', 'worker/knowledge/index.mjs', '--write', '--json'],
      { env, encoding: 'utf8' }
    )
    const briefJson = JSON.parse(briefOut)
    assert.equal(briefJson.entryCount, 2)
    assert.ok(briefJson.text.includes('Detailed explanation for target path'))
    assert.ok(fs.existsSync(briefJson.briefFilePath))
    assert.equal(fs.statSync(briefJson.briefFilePath).mode & 0o777, 0o600)
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true })
    fs.rmSync(tmpScratch, { recursive: true, force: true })
  }
})
