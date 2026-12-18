import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildHeadlessCommandSpec,
  resolveWorkerExecutionProfile
} from '../worker/runtime/index.mjs'
import {
  parseSaWorkerCommandSpec,
  rewriteSaWorkerCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import {
  assembleFuguTeam,
  attachReviewOutcomeToLastImplement,
  classifyVerifierStatus,
  computeDecayWeight,
  distillRoutingPlaybookWithLocalQwen,
  getRoutingExperienceSnapshot,
  loadRoutingExperience,
  loadRoutingPlaybook,
  promoteRoutingRule,
  recommendForRole,
  recordRoutingExperience,
  rejectRoutingRule,
  saveRoutingPlaybook,
  summarizeComboStats
} from '../worker/decision/index.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v520-test-'))
}

test('v5.2.0 buildHeadlessCommandSpec translates xhigh/ultra effort, pi --thinking, and native context flags', () => {
  const claudeSpec = buildHeadlessCommandSpec(
    { id: 'claude', orcaAgent: 'claude' },
    { prompt: 'analyze', cwd: os.tmpdir(), mode: 'plan', effort: 'xhigh', model: 'claude-opus-5-5', context: 'large' }
  )
  assert.ok(claudeSpec.args.includes('--effort') && claudeSpec.args.includes('xhigh'))
  assert.ok(claudeSpec.args.includes('--autocompact') && claudeSpec.args.includes('500000'))
  assert.ok(claudeSpec.args.includes('--model') && claudeSpec.args.includes('claude-opus-5-5'))

  const codexSpec = buildHeadlessCommandSpec(
    { id: 'codex', orcaAgent: 'codex' },
    { prompt: 'implement', cwd: os.tmpdir(), mode: 'build', effort: 'ultra', model: 'gpt-6.3-astra', context: 'compact' }
  )
  assert.ok(codexSpec.args.includes('model_reasoning_effort="ultra"'))
  assert.ok(codexSpec.args.includes('model_auto_compact_token_limit=120000'))
  assert.ok(codexSpec.args.includes('-m') && codexSpec.args.includes('gpt-6.3-astra'))

  const piSpec = buildHeadlessCommandSpec(
    { id: 'step-5', orcaAgent: 'pi' },
    { prompt: 'plan', cwd: os.tmpdir(), effort: 'xhigh', model: 'stepfun/step-5' }
  )
  assert.ok(piSpec.args.includes('--thinking') && piSpec.args.includes('xhigh'))
  assert.ok(piSpec.args.includes('--model') && piSpec.args.includes('stepfun/step-5'))

  const grokSpec = buildHeadlessCommandSpec(
    { id: 'grok', orcaAgent: 'grok' },
    { prompt: 'research', cwd: os.tmpdir(), mode: 'plan', effort: 'ultra', model: 'grok-4.7' }
  )
  assert.ok(grokSpec.args.includes('--reasoning-effort') && grokSpec.args.includes('xhigh'))

  const prof = resolveWorkerExecutionProfile({
    agent: { id: 'claude', orcaAgent: 'claude' },
    role: 'architect',
    roleProfile: { mode: 'plan', effort: 'xhigh', model: 'claude-fable-5-2', context: 'max_1m' }
  })
  assert.equal(prof.model, 'claude-fable-5-2')
  assert.equal(prof.effort, 'xhigh')
  assert.equal(prof.context, 'max_1m')
})

test('v5.2.0 parseSaWorkerCommandSpec & rewriteSaWorkerCommand preserve quoted prompts cleanly', () => {
  const cmd = 'sa-worker --agent auto --role implement --mode build --tier fast --with-memory "重构 DemoApp 运行时，保留 \\"G6\\" 门禁"'
  const spec = parseSaWorkerCommandSpec(cmd)
  assert.equal(spec.role, 'implement')
  assert.equal(spec.agent, 'auto')
  assert.equal(spec.mode, 'build')
  assert.match(spec.briefPreview, /重构 DemoApp/)

  const rewritten = rewriteSaWorkerCommand(cmd, {
    agentId: 'codex',
    model: 'gpt-6.3-astra',
    mode: 'build',
    effort: 'ultra',
    context: 'large'
  })
  assert.match(rewritten, /--agent codex/)
  assert.match(rewritten, /--model gpt-6\.3-astra/)
  assert.match(rewritten, /--effort ultra/)
  assert.match(rewritten, /--context large/)
  assert.ok(!rewritten.includes('--tier fast'), 'explicit model should drop conflicting --tier')
  assert.ok(rewritten.includes('--with-memory'))
  assert.ok(rewritten.endsWith('"重构 DemoApp 运行时，保留 \\"G6\\" 门禁"'))
})

test('v5.2.0 routing-learner records 0600 experience, respects quota gating, and distills via local Qwen fallback', async () => {
  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'routing-experience.jsonl')
  const playbookPath = path.join(tmp, 'routing-playbook.json')

  recordRoutingExperience(
    { repo: 'DemoApp', role: 'implement', agentId: 'claude', vendor: 'anthropic', model: 'claude-opus-5-5', effort: 'xhigh', context: 'large', ok: true, reviewVerdict: 'approved', elapsedMs: 42000, userOverrode: true },
    { ledgerPath }
  )
  recordRoutingExperience(
    { repo: 'DemoApp', role: 'implement', agentId: 'claude', vendor: 'anthropic', model: 'claude-opus-5-5', effort: 'xhigh', context: 'large', ok: true, reviewVerdict: 'approved', elapsedMs: 38000, userOverrode: false },
    { ledgerPath }
  )
  recordRoutingExperience(
    { repo: 'DemoApp', role: 'implement', agentId: 'grok', vendor: 'xai', model: 'grok-4.7-build-fast', effort: 'medium', context: 'auto', ok: false, failover: true, elapsedMs: 120000 },
    { ledgerPath }
  )

  const st = fs.statSync(ledgerPath)
  assert.equal(st.mode & 0o777, 0o600)
  const entries = loadRoutingExperience({ ledgerPath })
  assert.equal(entries.length, 3)

  const stats = summarizeComboStats(entries, { role: 'implement', repo: 'DemoApp' })
  assert.equal(stats[0].agentId, 'claude')
  assert.equal(stats[0].model, 'claude-opus-5-5')

  // Respects depleted quota: if claude is depleted, must not recommend claude
  const recHealthy = recommendForRole({
    role: 'implement',
    repo: 'DemoApp',
    roster: [
      { id: 'claude', available: true, depleted: false },
      { id: 'grok', available: true, depleted: false }
    ],
    ledgerPath,
    playbookPath
  })
  assert.equal(recHealthy.agentId, 'claude')
  assert.equal(recHealthy.model, 'claude-opus-5-5')

  const recDepleted = recommendForRole({
    role: 'implement',
    repo: 'DemoApp',
    roster: [
      { id: 'claude', available: true, depleted: true },
      { id: 'grok', available: true, depleted: false }
    ],
    ledgerPath,
    playbookPath
  })
  assert.equal(recDepleted, null, 'failed-only grok should not be recommended when claude is depleted')

  // Distill via local Ollama fallback when :8091 is down, rejecting hallucinated agent IDs
  const dist = await distillRoutingPlaybookWithLocalQwen({
    ledgerPath,
    playbookPath,
    fetchImpl: async (url) => {
      if (String(url).includes(':8091')) throw new Error('ECONNREFUSED')
      return {
        ok: true,
        json: async () => ({
          message: {
            content: JSON.stringify({
              insights: ['DemoApp 实现任务优先使用 claude-opus-5-5 + xhigh，审阅通过率 100%。'],
              recommendations: {
                implement: { agentId: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', context: 'large', reason: '2/2 审阅通过且用户偏好' },
                research: { agentId: 'hallucinated-agent', model: 'fake', effort: 'high', context: 'auto', reason: 'should be filtered' }
              }
            })
          }
        })
      }
    }
  })
  assert.equal(dist.ok, true)
  assert.match(dist.engine, /^ollama:/)
  assert.equal(dist.playbook.recommendations.implement.agentId, 'claude')
  assert.equal(dist.playbook.recommendations.research, undefined, 'hallucinated agentId must be rejected')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.2.0 supervisor pre-dispatch confirmation gate pauses writes, applies user edits, remembers role & logs override', async () => {
  const tmp = makeTmpDir()
  const experiencePath = path.join(tmp, 'exp.jsonl')
  const playbookPath = path.join(tmp, 'pb.json')
  const executedCommands = []
  let savedPolicyPatch = null
  let stepCall = 0

  const mockSuperAgent = {
    refreshEnvironment: async () => {},
    updateRoutingPolicy: async (patch) => {
      savedPolicyPatch = patch
      return { ok: true }
    },
    getSnapshot: () => ({
      roster: [
        { id: 'codex', label: 'Codex', orcaAgent: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 80, roles: ['implement', 'debug'] },
        { id: 'claude', label: 'Claude', orcaAgent: 'claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90, roles: ['implement', 'architect', 'review'] }
      ],
      worktrees: [{ id: 'wt-1', path: tmp, displayName: 'DemoApp · main', folderName: 'DemoApp', remoteRepoName: 'DemoApp', isMain: true }],
      projects: [],
      agentModels: { claude: [{ id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }] },
      policy: { confirmBeforeDispatch: 'writes', roleBindings: {}, roleProfiles: {} },
      circuitBreaker: { tripped: false }
    })
  }

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmp, 'threads.json'),
    threadsBaseDir: path.join(tmp, 'threads'),
    experiencePath,
    playbookPath,
    superAgent: mockSuperAgent,
    diffStatReader: async () => '',
    fetchImpl: async () => {
      stepCall += 1
      if (stepCall === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role implement --mode build "实现 FreeHand 适配器"',
                  label: '实现 FreeHand 适配器'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已按确认后的配队完成实现。' }) } }]
        })
      }
    },
    bashRunner: async ({ command }) => {
      executedCommands.push(command)
      return {
        ok: true,
        exitCode: 0,
        output: '[sa-worker] agent=claude (Claude, vendor=anthropic, mode=build, effort=xhigh, model=claude-opus-5-5, context=large)\n完成实现',
        elapsedMs: 120
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '实现 FreeHand 适配器' })
  // Wait until paused at awaiting_dispatch
  for (let i = 0; i < 80; i += 1) {
    const s = mgr.getSnapshot(sent.threadId)
    if (s.activeThread.messages[1]?.status === 'awaiting_dispatch') break
    await new Promise((r) => setTimeout(r, 15))
  }
  const pausedSnap = mgr.getSnapshot(sent.threadId)
  const pausedMsg = pausedSnap.activeThread.messages[1]
  assert.equal(pausedMsg.status, 'awaiting_dispatch')
  assert.equal(pausedSnap.activeThread.stage.code, 'needs_answer')
  assert.equal(pausedSnap.activeThread.stage.label, '待确认配队')
  assert.equal(executedCommands.length, 0, 'must NOT execute before user confirms')
  assert.equal(pausedMsg.dispatchApproval.items.length, 1)

  // User overrides to Claude + claude-opus-5-5 + xhigh + large + rememberRole
  await mgr.confirmDispatch({
    threadId: sent.threadId,
    rememberRole: true,
    items: [{ index: 0, agentId: 'claude', model: 'claude-opus-5-5', mode: 'build', effort: 'xhigh', context: 'large' }]
  })

  for (let i = 0; i < 100; i += 1) {
    const s = mgr.getSnapshot(sent.threadId)
    if (!s.runningThreadIds.includes(sent.threadId) && s.activeThread.messages[1]?.status === 'done') break
    await new Promise((r) => setTimeout(r, 15))
  }
  const doneSnap = mgr.getSnapshot(sent.threadId)
  assert.equal(doneSnap.activeThread.messages[1].status, 'done')
  assert.equal(executedCommands.length, 1)
  assert.match(executedCommands[0], /--agent claude/)
  assert.match(executedCommands[0], /--model claude-opus-5-5/)
  assert.match(executedCommands[0], /--effort xhigh/)
  assert.match(executedCommands[0], /--context large/)
  assert.equal(savedPolicyPatch?.roleBindings?.implement, 'claude')
  assert.equal(savedPolicyPatch?.roleProfiles?.implement?.model, 'claude-opus-5-5')
  assert.equal(savedPolicyPatch?.roleProfiles?.implement?.context, 'large')

  const exp = loadRoutingExperience({ ledgerPath: experiencePath })
  assert.equal(exp.length, 1)
  assert.equal(exp[0].agentId, 'claude')
  assert.equal(exp[0].model, 'claude-opus-5-5')
  assert.equal(exp[0].effort, 'xhigh')
  assert.equal(exp[0].context, 'large')
  assert.equal(exp[0].userOverrode, true)

  mgr.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.3.0 FuguNano verifier classification, pending≠win, 14d decay, model drift, and review back-propagation', () => {
  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'exp.jsonl')
  const now = Date.now()
  const dayMs = 24 * 60 * 60 * 1000

  // 1. Verifier status invariants
  assert.equal(classifyVerifierStatus({ ok: true, pending: true }), 'pending')
  assert.equal(classifyVerifierStatus({ ok: true, reviewVerdict: 'changes_requested' }), 'fail')
  assert.equal(classifyVerifierStatus({ ok: true, reviewVerdict: 'rejected' }), 'fail')
  assert.equal(classifyVerifierStatus({ ok: true, testsPassed: true }), 'verified_pass')
  assert.equal(classifyVerifierStatus({ ok: true, testsPassed: true, failover: true }), 'repaired_pass')
  assert.equal(classifyVerifierStatus({ ok: true }), 'unverified_ok')

  // 2. 14-day half-life decay + model drift
  const w0 = computeDecayWeight(now, { now })
  const w14 = computeDecayWeight(now - 14 * dayMs, { now })
  const wDrift = computeDecayWeight(now, { now, model: 'old-model', liveModelIds: new Set(['new-model']) })
  assert.ok(Math.abs(w0 - 1.0) < 0.01)
  assert.ok(Math.abs(w14 - 0.5) < 0.02, `expected ~0.5 at 14d, got ${w14}`)
  assert.ok(Math.abs(wDrift - 0.5) < 0.02, `expected 0.5 model-drift penalty, got ${wDrift}`)

  // 3. Pending rows must NEVER enter posterior
  recordRoutingExperience(
    { ts: now, repo: 'DemoApp', role: 'implement', agentId: 'grok', model: 'grok-4.7', ok: true, pending: true },
    { ledgerPath }
  )
  recordRoutingExperience(
    { ts: now, repo: 'DemoApp', role: 'implement', agentId: 'codex', model: 'gpt-6.3-astra', ok: true },
    { ledgerPath }
  )
  let entries = loadRoutingExperience({ ledgerPath })
  let stats = summarizeComboStats(entries, { role: 'implement', repo: 'DemoApp', now })
  assert.equal(stats.some((s) => s.agentId === 'grok'), false, 'pending outcome must never feed posterior')
  assert.equal(stats[0].agentId, 'codex')
  assert.equal(stats[0].verifiedRuns, 0)
  assert.equal(stats[0].unverifiedRuns, 1)

  // 4. Cross-vendor review verdict back-propagation upgrades implementer packet
  const bpApprove = attachReviewOutcomeToLastImplement({
    repo: 'DemoApp',
    reviewVerdict: 'approved',
    ledgerPath
  })
  assert.equal(bpApprove.updated, true)
  assert.equal(bpApprove.record.verifierStatus, 'verified_pass')
  entries = loadRoutingExperience({ ledgerPath })
  stats = summarizeComboStats(entries, { role: 'implement', repo: 'DemoApp', now })
  assert.equal(stats[0].verifiedRuns, 1)

  // Rejected verdict downgrades implementer packet to fail
  const bpReject = attachReviewOutcomeToLastImplement({
    repo: 'DemoApp',
    reviewVerdict: 'changes_requested',
    ledgerPath
  })
  assert.equal(bpReject.updated, true)
  assert.equal(bpReject.record.verifierStatus, 'fail')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.3.0 FuguNano promotion pipeline, conflict superseding, scoped retrieval & trustedOnly', async () => {
  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'exp.jsonl')
  const playbookPath = path.join(tmp, 'pb.json')

  // Seed 2 rules: a global trusted rule + a project candidate rule + a competing global candidate rule
  saveRoutingPlaybook(
    {
      engine: 'test',
      sampleCount: 4,
      insights: [],
      rules: [
        {
          id: 'rule_global_old',
          scope: 'global',
          repo: '*',
          role: 'implement',
          agentId: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'high',
          context: 'standard',
          status: 'trusted',
          supersededBy: null,
          source: 'human',
          reason: '全局旧规则',
          verifiedHits: 3
        },
        {
          id: 'rule_global_new',
          scope: 'global',
          repo: '*',
          role: 'implement',
          agentId: 'claude',
          model: 'claude-opus-5-5',
          effort: 'xhigh',
          context: 'large',
          status: 'candidate',
          supersededBy: null,
          source: 'qwen-distill',
          reason: '新候选',
          verifiedHits: 2
        },
        {
          id: 'rule_proj_alpha',
          scope: 'project',
          repo: 'DemoApp',
          role: 'implement',
          agentId: 'step-5',
          model: 'stepfun/step-5',
          effort: 'high',
          context: 'max_1m',
          status: 'candidate',
          supersededBy: null,
          source: 'qwen-distill',
          reason: 'DemoApp 长上下文候选',
          verifiedHits: 2
        }
      ]
    },
    { playbookPath }
  )

  const roster = [
    { id: 'codex', vendor: 'openai', available: true, depleted: false },
    { id: 'claude', vendor: 'anthropic', available: true, depleted: false },
    { id: 'step-5', vendor: 'stepfun', available: true, depleted: false }
  ]

  // Before promoting project rule, global trusted rule wins over project candidate
  const rec1 = recommendForRole({ role: 'implement', repo: 'DemoApp', roster, ledgerPath, playbookPath })
  assert.equal(rec1.ruleId, 'rule_global_old')
  assert.equal(rec1.status, 'trusted')

  // Promote competing global candidate -> old global rule automatically superseded!
  const promGlobal = promoteRoutingRule('rule_global_new', { playbookPath })
  assert.equal(promGlobal.ok, true)
  assert.deepEqual(promGlobal.supersededIds, ['rule_global_old'])
  const pbAfterGlobal = loadRoutingPlaybook({ playbookPath })
  const oldRule = pbAfterGlobal.rules.find((r) => r.id === 'rule_global_old')
  assert.equal(oldRule.status, 'superseded')
  assert.equal(oldRule.supersededBy, 'rule_global_new')

  // Promote project rule -> project trusted wins over global trusted for DemoApp, while other repos still get global trusted
  const promProj = promoteRoutingRule('rule_proj_alpha', { playbookPath })
  assert.equal(promProj.ok, true)
  const recAlpha = recommendForRole({ role: 'implement', repo: 'DemoApp', roster, ledgerPath, playbookPath, trustedOnly: true })
  assert.equal(recAlpha.ruleId, 'rule_proj_alpha')
  assert.equal(recAlpha.scope, 'project')
  const recOther = recommendForRole({ role: 'implement', repo: 'Conductor-dev', roster, ledgerPath, playbookPath, trustedOnly: true })
  assert.equal(recOther.ruleId, 'rule_global_new')
  assert.equal(recOther.scope, 'global')

  // Qwen re-distillation must NEVER overwrite existing trusted rules!
  recordRoutingExperience(
    { repo: 'Conductor-dev', role: 'research', agentId: 'grok', vendor: 'xai', model: 'grok-4.7', ok: true, elapsedMs: 12000 },
    { ledgerPath }
  )
  const dist = await distillRoutingPlaybookWithLocalQwen({
    ledgerPath,
    playbookPath,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              insights: ['research 候选 grok'],
              recommendations: {
                research: { agentId: 'grok', model: 'grok-4.7', effort: 'medium', context: 'auto', reason: '单次未验证退出0' }
              }
            })
          }
        }]
      })
    })
  })
  assert.equal(dist.ok, true)
  assert.equal(dist.playbook.rules.some((r) => r.id === 'rule_proj_alpha' && r.status === 'trusted'), true)
  assert.equal(dist.playbook.rules.some((r) => r.id === 'rule_global_new' && r.status === 'trusted'), true)
  const researchCand = dist.playbook.rules.find((r) => r.role === 'research' && r.agentId === 'grok')
  assert.equal(researchCand?.status, 'candidate', 'unverified single run must stay candidate, not auto-trusted')

  // Rejecting research candidate hides it from recommendations
  const rej = rejectRoutingRule(researchCand.id, { playbookPath })
  assert.equal(rej.ok, true)
  const recResearchTrustedOnly = recommendForRole({
    role: 'research',
    repo: 'Conductor-dev',
    roster: [...roster, { id: 'grok', vendor: 'xai', available: true, depleted: false }],
    ledgerPath,
    playbookPath,
    trustedOnly: true
  })
  assert.equal(recResearchTrustedOnly, null)

  const snap = getRoutingExperienceSnapshot({ ledgerPath, playbookPath })
  assert.equal(snap.trustedCount, 2)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.3.0 assembleFuguTeam enforces generation≠review and reports honestly on single-vendor pool', () => {
  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'exp.jsonl')
  const playbookPath = path.join(tmp, 'pb.json')

  const multiVendorRoster = [
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 95 },
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80 }
  ]
  const team = assembleFuguTeam({
    role: 'implement',
    implementerAgent: multiVendorRoster[0],
    roster: multiVendorRoster,
    repo: 'DemoApp',
    ledgerPath,
    playbookPath
  })
  assert.equal(team.needed, true)
  assert.equal(team.crossVendorSatisfied, true)
  assert.equal(team.reviewer.agentId, 'claude')
  assert.notEqual(team.reviewer.vendor, 'openai')

  // Single-vendor pool must honestly warn instead of fabricating a reviewer
  const singleVendorRoster = [
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 95 },
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: true, remainingPct: 0 }
  ]
  const singleTeam = assembleFuguTeam({
    role: 'implement',
    implementerAgent: singleVendorRoster[0],
    roster: singleVendorRoster,
    repo: 'DemoApp',
    ledgerPath,
    playbookPath
  })
  assert.equal(singleTeam.needed, true)
  assert.equal(singleTeam.crossVendorSatisfied, false)
  assert.equal(singleTeam.reviewer, null)
  assert.match(singleTeam.honestyNote, /未能做到 generation ≠ review/)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.3.0 supervisor shadow mode logs shadowPick without overriding dispatch and attaches teamAssembly', async () => {
  const tmp = makeTmpDir()
  const experiencePath = path.join(tmp, 'exp.jsonl')
  const playbookPath = path.join(tmp, 'pb.json')

  // Pre-seed a trusted rule for claude
  saveRoutingPlaybook(
    {
      engine: 'human',
      sampleCount: 3,
      insights: [],
      rules: [
        {
          id: 'rule_trusted_claude',
          scope: 'global',
          repo: '*',
          role: 'implement',
          agentId: 'claude',
          model: 'claude-opus-5-5',
          effort: 'xhigh',
          context: 'large',
          status: 'trusted',
          supersededBy: null,
          source: 'human',
          reason: '已晋升实现规则',
          verifiedHits: 3
        }
      ]
    },
    { playbookPath }
  )

  const mockSuperAgent = {
    refreshEnvironment: async () => {},
    getSnapshot: () => ({
      roster: [
        { id: 'codex', label: 'Codex', orcaAgent: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 95, roles: ['implement', 'debug'] },
        { id: 'claude', label: 'Claude', orcaAgent: 'claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 60, roles: ['implement', 'review'] }
      ],
      worktrees: [{ id: 'wt-1', path: tmp, displayName: 'DemoApp · main', folderName: 'DemoApp', remoteRepoName: 'DemoApp', isMain: true }],
      projects: [],
      agentModels: {},
      policy: {
        confirmBeforeDispatch: 'writes',
        learningMode: 'shadow',
        roleBindings: {},
        roleProfiles: {},
        rolePreferences: { implement: ['codex', 'claude'], review: ['claude', 'codex'] }
      },
      circuitBreaker: { tripped: false }
    })
  }

  let step = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmp, 'threads.json'),
    threadsBaseDir: path.join(tmp, 'threads'),
    experiencePath,
    playbookPath,
    superAgent: mockSuperAgent,
    diffStatReader: async () => '',
    fetchImpl: async () => {
      step += 1
      if (step === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role implement --mode build "实现测试"',
                  label: '实现测试'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '完成' }) } }]
        })
      }
    },
    bashRunner: async () => ({
      ok: true,
      exitCode: 0,
      output: '[sa-worker] agent=codex (Codex, vendor=openai, mode=build, effort=medium)\nℹ pass 5\nℹ fail 0',
      elapsedMs: 100
    })
  })

  const sent = await mgr.sendMessage({ text: '实现测试' })
  for (let i = 0; i < 80; i += 1) {
    if (mgr.getSnapshot(sent.threadId).activeThread.messages[1]?.status === 'awaiting_dispatch') break
    await new Promise((r) => setTimeout(r, 15))
  }
  const approval = mgr.getSnapshot(sent.threadId).activeThread.messages[1].dispatchApproval
  assert.equal(approval.learningMode, 'shadow')
  assert.equal(approval.items[0].agentId, 'codex', 'shadow mode must NOT override default codex pick with claude')
  assert.equal(approval.items[0].recommendation, null)
  assert.equal(approval.items[0].shadowPick.agentId, 'claude', 'shadowPick must record FuguNano recommendation')
  assert.equal(approval.items[0].teamAssembly.crossVendorSatisfied, true)
  assert.equal(approval.items[0].teamAssembly.reviewer.agentId, 'claude')

  await mgr.confirmDispatch({ threadId: sent.threadId, items: [] })
  for (let i = 0; i < 100; i += 1) {
    const s = mgr.getSnapshot(sent.threadId)
    if (!s.runningThreadIds.includes(sent.threadId) && s.activeThread.messages[1]?.status === 'done') break
    await new Promise((r) => setTimeout(r, 15))
  }
  const logged = loadRoutingExperience({ ledgerPath: experiencePath })
  assert.equal(logged.length, 1)
  assert.equal(logged[0].agentId, 'codex')
  assert.equal(logged[0].verifierStatus, 'verified_pass', 'detected node:test pass 5 / fail 0 -> verified_pass')
  assert.equal(logged[0].shadowPick.agentId, 'claude')

  mgr.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})
