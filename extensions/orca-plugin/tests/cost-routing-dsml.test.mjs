import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  classifyFailureKind,
  extractTaskFeatures,
  pruneInfraPollutedExperience,
  recordRoutingExperience,
  scoreWithLocalBandit,
  summarizeComboStats
} from '../worker/decision/index.mjs'
import { appendBrainTrace, writeStepDigest } from '../worker/orchestrator/chat-store.mjs'
import {
  looksLikeMalformedProtocolOutput,
  parseFreehandActions,
  parseSaWorkerMetadata
} from '../worker/orchestrator/freehand-runtime.mjs'
import { resolveEffectiveModelLabel } from '../worker/runtime/index.mjs'
import { resolveUnifiedWorkerDispatch } from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-cost-dsml-'))
}

test('parseFreehandActions parses DeepSeek-1214 mutated double-pipe DSML invoke name="action" and leak detector catches broken DSML', () => {
  const mutatedDsml = [
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="action" string="true">bash</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="command" string="true">ls -la /tmp/scratch/ && wc -l /tmp/scratch/*.md 2>/dev/null</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="timeout_s" string="true">30</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="label" string="true">列出 scratch 文件</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>'
  ].join('\n')

  const actions = parseFreehandActions(mutatedDsml)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].action, 'bash')
  assert.match(actions[0].command, /ls -la \/tmp\/scratch/)
  assert.equal(actions[0].timeoutSec, 30)
  assert.equal(actions[0].label, '列出 scratch 文件')

  assert.equal(looksLikeMalformedProtocolOutput('<｜｜DSML｜｜ calls>\n<truncated'), true)
  assert.equal(looksLikeMalformedProtocolOutput('正常中文回答，不含协议标签。'), false)
})

test('cost × complexity × quota routing steers trivial/low chores to high-quota domestic economy models instead of Claude Opus, and cools down vendor streaks', () => {
  const roster = [
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 68, roles: ['implement', 'architect', 'review'] },
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 66, roles: ['implement', 'architect', 'debug'] },
    { id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['implement', 'research', 'debug', 'review'] },
    { id: 'minimax-m3', label: 'MiniMax', vendor: 'minimax', available: true, depleted: false, remainingPct: 100, roles: ['implement', 'research'] },
    { id: 'grok', label: 'Grok', vendor: 'xai', available: true, depleted: false, remainingPct: 98, roles: ['research', 'review'] }
  ]

  // 1. Step-level feature extraction must NOT be polluted by a long "迁移架构" parent prompt
  const choreFeatures = extractTaskFeatures({
    prompt: '请完成整个系统的全面重构与架构迁移，把所有核心模块都升级到新框架并做全量验证。',
    stepPrompt: '搬运 review-plan.md 到 scratch',
    effort: 'low',
    role: 'implement',
    repo: 'DemoApp'
  })
  assert.equal(choreFeatures.scopeSize, 'small')
  assert.equal(choreFeatures.riskLevel, 'low')
  assert.equal(choreFeatures.taskKind, 'ops')

  // Even with Claude having prior wins, a trivial chore MUST pick a cheap 100%-quota domestic model
  const chorePick = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: choreFeatures,
    roster,
    entries: [
      { role: 'implement', repo: 'DemoApp', agentId: 'claude', verifierStatus: 'verified_pass', ok: true, ts: Date.now() },
      { role: 'implement', repo: 'DemoApp', agentId: 'claude', verifierStatus: 'verified_pass', ok: true, ts: Date.now() }
    ]
  })
  assert.notEqual(chorePick.chosen.agentId, 'claude')
  assert.equal(chorePick.chosen.costTier, 'economy')

  // 2. If Claude is the ONLY available agent on a medium task:
  //    - default (`balanced`) preserves native/opus model without forced sonnet downgrade
  //    - explicit `economy` budgetPreset downgrades routine Claude tasks to sonnet
  const onlyClaudeDefault = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium', effort: 'medium' },
    roster: [roster[0]],
    entries: [{ role: 'implement', repo: 'DemoApp', agentId: 'claude', model: 'opus', verifierStatus: 'verified_pass', ok: true, ts: Date.now() }]
  })
  assert.equal(onlyClaudeDefault.chosen.agentId, 'claude')
  assert.equal(onlyClaudeDefault.chosen.model, 'opus')

  const onlyClaudeEconomy = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium', effort: 'medium', budgetPreset: 'economy' },
    roster: [roster[0]],
    entries: [{ role: 'implement', repo: 'DemoApp', agentId: 'claude', model: 'opus', verifierStatus: 'verified_pass', ok: true, ts: Date.now() }]
  })
  assert.equal(onlyClaudeEconomy.chosen.agentId, 'claude')
  assert.equal(onlyClaudeEconomy.chosen.model, 'sonnet')

  // 3. Single-authority reroute drops Brain's foreign `--model opus` when switching to an economy agent
  const unified = resolveUnifiedWorkerDispatch({
    spec: { role: 'implement', agent: 'claude', model: 'opus', effort: 'low', mode: 'build' },
    userText: '请继续',
    roster,
    decision: chorePick,
    learningMode: 'prefill'
  })
  assert.equal(unified.agent.id, chorePick.chosen.agentId)
  assert.notEqual(unified.profile.model, 'opus')

  // 4. Consecutive flagship vendor streak applies cooldown penalty
  const noStreak = scoreWithLocalBandit({
    role: 'architect',
    repo: 'DemoApp',
    features: { taskKind: 'refactor', scopeSize: 'large', riskLevel: 'high', effort: 'high' },
    roster,
    recentVendors: []
  })
  const withStreak = scoreWithLocalBandit({
    role: 'architect',
    repo: 'DemoApp',
    features: { taskKind: 'refactor', scopeSize: 'large', riskLevel: 'high', effort: 'high' },
    roster,
    recentVendors: ['anthropic', 'anthropic', 'anthropic']
  })
  const claudeProbBefore = noStreak.probabilities.find((p) => p.agentId === 'claude')?.probability || 0
  const claudeProbAfter = withStreak.probabilities.find((p) => p.agentId === 'claude')?.probability || 0
  assert.ok(claudeProbAfter < claudeProbBefore, '3x consecutive flagship calls should reduce flagship selection probability')
})

test('resolveEffectiveModelLabel populates default model cleanly for sa-worker metadata without breaking parentheses regex', () => {
  const eff = resolveEffectiveModelLabel({ id: 'codex', orcaAgent: 'codex' }, { model: null })
  assert.ok(eff.model.length > 0)
  assert.equal(eff.isDefault, true)
  const line = `[sa-worker] agent=codex (Codex, vendor=openai, mode=plan, effort=high, model=${eff.model}·默认, idle=420s, max=3600s)`
  const meta = parseSaWorkerMetadata(line)
  assert.equal(meta.agentId, 'codex')
  assert.equal(meta.modelUsed, `${eff.model}·默认`)
})

test('infra errors are excluded from routing experience and pruneInfraPollutedExperience cleans legacy pytest pollution', () => {
  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'exp.jsonl')

  assert.equal(classifyFailureKind('claude-code:unrecognized_model {"model":"pytest"}', { model: 'pytest' }), 'infra_error')
  assert.equal(classifyFailureKind('AssertionError: expected 1 to equal 2', { model: 'opus' }), 'task_failure')

  // recordRoutingExperience skips infra_error
  const skipped = recordRoutingExperience(
    {
      repo: 'DemoApp',
      role: 'architect',
      agentId: 'antigravity',
      vendor: 'google',
      model: 'pytest',
      ok: false,
      errorText: 'unrecognized_model'
    },
    { ledgerPath }
  )
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'infra_error')

  // Seed legacy dirty rows + 1 clean row and prune
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ role: 'architect', repo: 'DemoApp', agentId: 'antigravity', model: 'pytest', ok: false, verifierStatus: 'fail', ts: Date.now() }),
      JSON.stringify({ role: 'research', repo: 'DemoApp', agentId: 'grok', model: 'grok-4.7-build-fast', ok: true, verifierStatus: 'unverified_ok', ts: Date.now() })
    ].join('\n') + '\n',
    'utf8'
  )
  // summarizeComboStats ignores legacy pytest row even before pruning
  const statsBefore = summarizeComboStats(
    fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  )
  assert.equal(statsBefore.some((s) => s.agentId === 'antigravity'), false)

  const pruned = pruneInfraPollutedExperience({ ledgerPath })
  assert.equal(pruned.ok, true)
  assert.equal(pruned.removed, 1)
  assert.equal(pruned.kept, 1)
})

test('appendBrainTrace persists 0600 JSONL and writeStepDigest distills large worker outputs cleanly', () => {
  const tmp = makeTmpDir()
  const baseDir = path.join(tmp, 'threads')
  const rec = appendBrainTrace(
    'st_trace_1',
    { turnId: 'm_1', step: 1, brainId: 'deepseek-flash', latencyMs: 1200, promptChars: 4200, outputChars: 180, parsedActions: ['bash:调研'], outcome: 'parsed' },
    baseDir
  )
  assert.equal(rec.step, 1)
  const tracePath = path.join(baseDir, 'st_trace_1', 'brain-trace.jsonl')
  assert.equal(fs.statSync(tracePath).mode & 0o777, 0o600)

  const scratchDir = path.join(baseDir, 'st_trace_1', 'scratch')
  const bigOutput = [
    '[sa-worker] agent=grok (Grok)',
    '[sa-worker:progress] scanning...',
    ...Array.from({ length: 50 }, (_, i) => `Finding line #${i + 1}: important architectural evidence for module_${i + 1} with detailed contract notes.`)
  ].join('\n')
  const digestPath = writeStepDigest({
    scratchDir,
    pillKey: 'fh_1',
    title: '盘点架构',
    agentLabel: 'Grok',
    modelUsed: 'grok-4.7-build-fast',
    output: bigOutput,
    changedFiles: [{ path: 'src/core.py' }]
  })
  assert.ok(digestPath && fs.existsSync(digestPath))
  const digestText = fs.readFileSync(digestPath, 'utf8')
  assert.match(digestText, /# Step Digest: 盘点架构/)
  assert.match(digestText, /src\/core\.py/)
  assert.doesNotMatch(digestText, /\[sa-worker:progress\]/)
})
