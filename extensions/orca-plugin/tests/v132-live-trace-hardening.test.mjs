import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildModelEffortArms,
  isLocalRepoResearchTask,
  routeWithBudgetUtility,
  runDecisionModel,
  scoreWithLocalBandit
} from '../worker/decision/index.mjs'
import { DEFAULT_DEV_DIMENSIONS, refinePromptDraft } from '../worker/knowledge/index.mjs'
import {
  countActiveThreadDelegations,
  evaluateAutonomousAskGuard,
  readBestDiskEvidence,
  resolveUnifiedWorkerDispatch
} from '../worker/orchestrator/index.mjs'
import { hasActiveReadOnlyUserConstraint } from '../worker/orchestrator/wakeup-supervision.mjs'
import {
  buildHeadlessCommandSpec,
  readZcodeConfiguredProvider,
  resolveZcodeModelArg
} from '../worker/runtime/index.mjs'

// ── Fix 1: Prompt Refiner & Scoped Read-Only False Positive Guard ─────────────

test('v13.2 Prompt Refiner default dimensions and historical "只读范围" phrasing do NOT lock thread into read-only', () => {
  const scopeDim = DEFAULT_DEV_DIMENSIONS.find((d) => d.id === 'scope_boundaries')
  assert.ok(scopeDim)
  assert.doesNotMatch(scopeDim.detail, /只读/)

  const refined = refinePromptDraft({ rawPrompt: '请继续迭代优化 memfw，优化完了实际测试后继续优化', worktreeName: 'memfw' })
  assert.equal(
    hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: refined.refinedPrompt }] }),
    false,
    'fresh refined prompt must never activate read-only lock'
  )

  // Historical thread message produced by older Prompt Refiner containing "只读范围"
  const legacyRefined = [
    '## 任务目标（重构与优化）',
    '请继续迭代优化memfw，优化完了实际测试后继续优化',
    '## 核查与执行维度',
    '- **目标范围与改动边界**：明确涉及模块、只读范围与禁止触碰的文件或域边界'
  ].join('\n')
  assert.equal(
    hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: legacyRefined }] }),
    false,
    'legacy Prompt Refiner "只读范围" clause must not false-trigger global read-only lock'
  )

  // Genuine global read-only constraints MUST still fail-closed!
  assert.equal(
    hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: '只读，不要修改任何代码' }] }),
    true
  )
  assert.equal(
    hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: '先只读分析一下，别动代码' }] }),
    true
  )
  assert.equal(
    hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: 'strictly read-only audit please' }] }),
    true
  )
})

// ── Fix 2: Block cloudOnly (manus-research) on Local Repo Research ────────────

test('v13.2 isLocalRepoResearchTask blocks cloudOnly manus-research for local repo research while preserving web research', async () => {
  const localPrompt =
    '仓库 /Users/alice/Documents/demo，只读分析，基线分支 s3-docs-contract @ 72657c35。核查 src/demo/runtime/section_map.py 与 tests/test_recall_evidence.py。'
  const webPrompt = '调研 2026 年主流 LLM Router 开源方案与论文对比，给出公开基准和选型建议。'

  assert.equal(isLocalRepoResearchTask(localPrompt), true)
  assert.equal(isLocalRepoResearchTask(webPrompt), false)

  const roster = [
    { id: 'manus-research', label: 'Manus', vendor: 'manus', cloudOnly: true, available: true, depleted: false, remainingPct: 100, roles: ['research'] },
    { id: 'glm-53', label: 'GLM', vendor: 'zhipu', cloudOnly: false, available: true, depleted: false, remainingPct: 90, roles: ['implement', 'review', 'research'] },
    { id: 'claude', label: 'Claude', vendor: 'anthropic', cloudOnly: false, available: true, depleted: false, remainingPct: 80, roles: ['implement', 'review', 'research'] }
  ]

  // 1. budget-router buildModelEffortArms & routeWithBudgetUtility
  const { arms, maskedUnhealthyAgents } = buildModelEffortArms({ roster, role: 'research', stepPrompt: localPrompt })
  assert.ok(!arms.some((a) => a.agentId === 'manus-research'), 'manus-research must be masked out for local repo research')
  assert.ok(maskedUnhealthyAgents.some((m) => m.agentId === 'manus-research' && m.reason === 'cloud_only_local_repo'))

  const routed = routeWithBudgetUtility({ roster, role: 'research', stepPrompt: localPrompt })
  assert.notEqual(routed.chosen?.agentId, 'manus-research')

  // 2. local-bandit & runDecisionModel (Nemotron candidate filtering)
  const bandit = scoreWithLocalBandit({ roster, role: 'research', stepPrompt: localPrompt })
  assert.notEqual(bandit.chosen?.agentId, 'manus-research')
  assert.ok(!bandit.probabilities.some((p) => p.agentId === 'manus-research'))

  let capturedSystemOneCriteriaKeys = null
  await runDecisionModel({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8000/v1/systemone',
    role: 'research',
    stepPrompt: localPrompt,
    roster,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body)
      capturedSystemOneCriteriaKeys = Object.keys(body.questions?.[0]?.criteria || {})
      return { ok: false, status: 503 }
    }
  })
  assert.ok(Array.isArray(capturedSystemOneCriteriaKeys))
  assert.ok(!capturedSystemOneCriteriaKeys.includes('manus-research'), 'SystemOne must not even receive manus-research as a candidate on local repo research')

  // 3. dispatch-planner resolveUnifiedWorkerDispatch
  const unified = resolveUnifiedWorkerDispatch({
    spec: { role: 'research', agent: 'auto', prompt: localPrompt },
    userText: localPrompt,
    roster,
    decision: { engine: 'nemotron-local', chosen: { agentId: 'manus-research', effort: 'medium' }, confidence: 0.9 },
    learningMode: 'prefill'
  })
  assert.notEqual(unified.agent?.id, 'manus-research')

  // 4. Web research STILL allows manus-research
  const webArms = buildModelEffortArms({ roster, role: 'research', stepPrompt: webPrompt })
  assert.ok(webArms.arms.some((a) => a.agentId === 'manus-research'))
})

// ── Fix 3: Runtime Autonomous Delivery `ask` Guard ────────────────────────────

test('v13.2 evaluateAutonomousAskGuard suppresses premature in-flight and routine delivery asks while allowing critical blockers', () => {
  const thread = {
    messages: [
      {
        role: 'assistant',
        id: 'm1',
        delegations: [
          { jobId: 'job_a', status: 'working', title: 'review 1' },
          { jobId: 'job_b', status: 'working', title: 'review 2' },
          { jobId: 'job_c', status: 'done', title: 'gate' }
        ]
      }
    ]
  }
  assert.equal(countActiveThreadDelegations(thread), 2)
  assert.equal(countActiveThreadDelegations(thread, { excludeJobId: 'job_a' }), 1)

  const branchAsk = {
    action: 'ask',
    question: '`s3-docs-contract` @ `72314d4f` 的增量收口门禁已判 READY。现在要怎么处理这条分支？',
    options: ['推到远端并直接合并到 main', '只 push 分支、开 PR 等 CI', '先别动：等两路复核'],
    context: '在飞还有 3 个 glm-53 只读任务'
  }

  // Case 1: in-flight siblings -> intercepted
  const g1 = evaluateAutonomousAskGuard({ parsed: branchAsk, policy: { autonomousDelivery: true }, runningJobsCount: 3, askGuardRetries: 0 })
  assert.equal(g1.intercept, true)
  assert.equal(g1.reason, 'in_flight_siblings')
  assert.match(g1.nudgeMessage, /3 个后台 Worker/)

  // Case 2: 0 running siblings, routine branch/PR/merge question -> intercepted
  const g2 = evaluateAutonomousAskGuard({ parsed: branchAsk, policy: { autonomousDelivery: true }, runningJobsCount: 0, askGuardRetries: 0 })
  assert.equal(g2.intercept, true)
  assert.equal(g2.reason, 'routine_delivery_workflow')
  assert.match(g2.nudgeMessage, /sa-pr-merge/)

  // Case 3: critical destructive/credential ask -> MUST pass through!
  const forcePushAsk = {
    action: 'ask',
    question: '远端历史已分叉，是否需要 git push --force 改写公开历史？',
    options: ['不要强推', '执行强推']
  }
  const g3 = evaluateAutonomousAskGuard({ parsed: forcePushAsk, policy: { autonomousDelivery: true }, runningJobsCount: 2, askGuardRetries: 0 })
  assert.equal(g3.intercept, false)
  assert.equal(g3.reason, 'critical_human_blocker')

  // Case 4: autonomousDelivery disabled -> pass through
  const g4 = evaluateAutonomousAskGuard({ parsed: branchAsk, policy: { autonomousDelivery: false }, runningJobsCount: 2, askGuardRetries: 0 })
  assert.equal(g4.intercept, false)

  // Case 5: retry cap -> pass through (never infinite loop)
  const g5 = evaluateAutonomousAskGuard({ parsed: branchAsk, policy: { autonomousDelivery: true }, runningJobsCount: 2, askGuardRetries: 2 })
  assert.equal(g5.intercept, false)
  assert.equal(g5.reason, 'max_guard_retries_reached')
})

// ── Fix 4: ZCode BigModel Provider Adaptation & Read-Only Effort Tuning ───────

test('v13.2 ZCode BigModel provider omits/rewrites zai/ prefix and keeps plan medium effort lightweight', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-zcode-'))
  try {
    fs.writeFileSync(path.join(tmpDir, 'setting.json'), JSON.stringify({ providerFamilyDomain: 'bigmodel' }), 'utf8')
    fs.writeFileSync(
      path.join(tmpDir, 'provider_config.json'),
      JSON.stringify({ ModelSelection: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4' } }),
      'utf8'
    )

    const cfg = readZcodeConfiguredProvider({ configDir: tmpDir })
    assert.equal(cfg.domain, 'bigmodel')
    assert.equal(cfg.providerId, 'account:bigmodel-individual-coding-plan')
    assert.equal(cfg.modelId, 'GLM-5.4')

    // Default catalog model `zai/glm-5.4` matches active BigModel default `GLM-5.4` -> omit `--model`
    assert.equal(resolveZcodeModelArg('zai/glm-5.4', { configDir: tmpDir }), null)
    const specDefault = buildHeadlessCommandSpec(
      { orcaAgent: 'zcode' },
      { prompt: 'analyze', cwd: tmpDir, mode: 'plan', effort: 'medium', model: 'zai/glm-5.4', zcodeConfigDir: tmpDir }
    )
    assert.ok(!specDefault.args.includes('--model'), 'must NOT pass --model zai/glm-5.4 on BigModel login')
    assert.ok(specDefault.args.includes('--effort') && specDefault.args[specDefault.args.indexOf('--effort') + 1] === 'low')

    // Explicit non-default GLM model on BigModel -> rewrite `zai/` to active BigModel providerId
    assert.equal(
      resolveZcodeModelArg('zai/glm-5.3', { configDir: tmpDir }),
      'account:bigmodel-individual-coding-plan/glm-5.3'
    )

    // Build mode with medium effort still uses high
    const specBuild = buildHeadlessCommandSpec(
      { orcaAgent: 'zcode' },
      { prompt: 'fix bug', cwd: tmpDir, mode: 'build', effort: 'medium', model: 'zai/glm-5.3', zcodeConfigDir: tmpDir }
    )
    assert.equal(specBuild.args[specBuild.args.indexOf('--effort') + 1], 'high')
    assert.equal(specBuild.args[specBuild.args.indexOf('--model') + 1], 'account:bigmodel-individual-coding-plan/glm-5.3')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ── Fix 5: Strip [sa-worker:*] diagnostic footers in readBestDiskEvidence ─────

test('v13.2 readBestDiskEvidence strips [sa-worker:*] telemetry footers before grounding excerpt selection', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-evidence-'))
  try {
    const cleanReport = path.join(tmpDir, 'report.md')
    const noisyLog = path.join(tmpDir, 'step.log')
    fs.writeFileSync(cleanReport, '## Result\nMerged and pushed main -> origin/main (`72314d4f`), 311 passed / 0 failed.', 'utf8')
    fs.writeFileSync(
      noisyLog,
      'short stub\n[sa-worker:runtime] model=MiniMax-M4\n[sa-worker:provenance] ' + JSON.stringify({ agentId: 'minimax-m3', pad: 'x'.repeat(200) }),
      'utf8'
    )
    const excerpt = readBestDiskEvidence('', { outputFilePath: cleanReport, logPath: noisyLog }, 1000)
    assert.match(excerpt, /311 passed \/ 0 failed/)
    assert.doesNotMatch(excerpt, /\[sa-worker:provenance\]/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
