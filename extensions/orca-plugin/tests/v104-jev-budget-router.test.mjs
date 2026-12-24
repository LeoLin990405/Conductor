import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  BUDGET_UTILITY_PRESETS,
  assessSemanticDifficulty,
  buildFlywheelExperienceDraft,
  buildModelEffortArms,
  normalizeBudgetUtilityConfig,
  recordStickySessionRoute,
  resolveStickySessionRoute,
  routeWithBudgetUtility
} from '../worker/decision/index.mjs'
import {
  loadHarnessProfile,
  resolveEffectiveHarness,
  rollbackHarnessProfile,
  saveHarnessProfile
} from '../worker/knowledge/harness-profile.mjs'
import { evaluateBatchDispatchActions } from '../worker/orchestrator/chat-routing-helpers.mjs'

const MOCK_ROSTER = [
  { id: 'glm-53', label: 'GLM-5.3', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95, defaultModel: 'glm-5.3' },
  { id: 'minimax-m3', label: 'MiniMax-M3', vendor: 'minimax', available: true, depleted: false, remainingPct: 92, defaultModel: 'MiniMax-M3' },
  { id: 'step-5', label: 'Step-5', vendor: 'stepfun', available: true, depleted: false, remainingPct: 90, defaultModel: 'step-5' },
  { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, defaultModel: 'gpt-5.4' },
  { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, defaultModel: 'opus' }
]

describe('Conductor v10.4 Jev Cost-to-Outcome Budget Router', () => {
  it('assesses semantic difficulty rather than raw prompt length', () => {
    const longTrivial =
      '背景说明：'.repeat(40) + '这是一段非常冗长的上下文背景铺垫，但实际上本次只需要改个文案，本质就是 7 + 5。'
    assert.ok(longTrivial.length > 200)
    assert.equal(
      assessSemanticDifficulty({
        role: 'implement',
        stepPrompt: longTrivial,
        features: { taskKind: 'docs', scopeSize: 'large', riskLevel: 'low' }
      }),
      'low'
    )

    const shortHard = '修复 mmap SIGBUS 竞态与原子发布回滚状态机不变量'
    assert.ok(shortHard.length < 60)
    assert.equal(
      assessSemanticDifficulty({
        role: 'implement',
        stepPrompt: shortHard,
        features: { taskKind: 'debug', scopeSize: 'small', riskLevel: 'medium' }
      }),
      'high'
    )
  })

  it('expands valid model@effort arms honoring CLI constraints (claude keeps native opus on balanced, pairs sonnet on economy)', () => {
    const { arms, maskedUnhealthyAgents } = buildModelEffortArms({
      roster: MOCK_ROSTER,
      role: 'implement'
    })
    assert.equal(maskedUnhealthyAgents.length, 0)
    const glmArms = arms.filter((a) => a.agentId === 'glm-53').map((a) => a.armKey)
    assert.deepEqual(glmArms, ['glm-53@low', 'glm-53@high'])
    const claudeLow = arms.find((a) => a.armKey === 'claude@low')
    const claudeHigh = arms.find((a) => a.armKey === 'claude@high')
    assert.equal(claudeLow?.model, 'opus')
    assert.equal(claudeHigh?.model, 'opus')

    const ecoArms = buildModelEffortArms({
      roster: MOCK_ROSTER,
      role: 'implement',
      budgetPreset: 'economy'
    }).arms
    assert.equal(ecoArms.find((a) => a.armKey === 'claude@low')?.model, 'sonnet')
    assert.equal(ecoArms.find((a) => a.armKey === 'claude@high')?.model, 'opus')
  })

  it('switches routing frontier purely by 4D utility weights without retraining (economy vs quality)', () => {
    const features = { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium', needsCrossFile: false }
    const eco = routeWithBudgetUtility({
      role: 'implement',
      features,
      stepPrompt: '实现缓存过期清理逻辑并补充单测',
      roster: MOCK_ROSTER,
      budgetUtility: { preset: 'economy', autoEscalateLowConfidence: false }
    })
    const qual = routeWithBudgetUtility({
      role: 'implement',
      features: { ...features, riskLevel: 'high', scopeSize: 'large', needsCrossFile: true },
      stepPrompt: '设计分布式事务一致性状态机与原子发布回滚协议',
      roster: MOCK_ROSTER,
      budgetUtility: { preset: 'quality', autoEscalateLowConfidence: false }
    })
    assert.equal(eco.chosen.costTier, 'economy')
    assert.ok(['low', 'medium'].includes(eco.chosen.effort))
    assert.ok(['flagship', 'standard'].includes(qual.chosen.costTier))
    assert.equal(qual.chosen.effort, 'high')

    const norm = normalizeBudgetUtilityConfig({ weights: { quality: 2, cost: 1, latency: 1, stability: 1 } })
    const sum = norm.weights.quality + norm.weights.cost + norm.weights.latency + norm.weights.stability
    assert.ok(Math.abs(sum - 1) < 1e-3)
    assert.deepEqual(BUDGET_UTILITY_PRESETS.economy, { quality: 0.27, cost: 0.47, stability: 0.16, latency: 0.10 })
  })

  it('masks unhealthy / infra-cooldown nodes BEFORE softmax and re-normalizes surviving conditional probabilities', () => {
    const res = routeWithBudgetUtility({
      role: 'implement',
      features: { taskKind: 'backend', scopeSize: 'large', riskLevel: 'high', needsCrossFile: true },
      stepPrompt: '修复并发事务竞态与回滚协议',
      roster: [
        ...MOCK_ROSTER.filter((a) => a.id !== 'codex'),
        { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: true, remainingPct: 0 }
      ],
      recentInfraFailures: { claude: 2 },
      budgetUtility: 'quality'
    })
    const maskedIds = new Set(res.maskedUnhealthyAgents.map((m) => m.agentId))
    assert.ok(maskedIds.has('claude'), 'claude with >=2 infra failures must be masked before softmax')
    assert.ok(maskedIds.has('codex'), 'depleted codex must be masked before softmax')
    assert.ok(!res.topArms.some((a) => a.agentId === 'claude' || a.agentId === 'codex'))
    assert.ok(['step-5', 'glm-53', 'minimax-m3'].includes(res.chosen.agentId))
  })

  it('enforces session-level sticky routing across turns and yields on review, parallel fan-out, or upstream failure', async () => {
    const thread = { id: 'th_sticky_1', stickyRoutes: {} }
    const makeAction = (label, role = 'implement') => ({
      command: `sa-worker --agent auto --role ${role} --mode build --prompt "${label}"`,
      label
    })
    const makeSpec = (role = 'implement', brief = '实现模块') => ({
      agent: 'auto',
      role,
      mode: 'build',
      effort: '',
      model: '',
      context: '',
      briefPreview: brief
    })

    const stubDecisionRunner = async ({ role }) => ({
      engine: 'local-bandit',
      chosen: { agentId: role === 'review' ? 'claude' : 'glm-53', vendor: role === 'review' ? 'anthropic' : 'zhipu', effort: 'high' },
      confidence: 0.85,
      lowConfidence: false,
      shouldAskConfirm: false
    })

    // Turn 1: resolves and locks thread.stickyRoutes.implement
    const act1 = makeAction('第一步实现')
    const r1 = await evaluateBatchDispatchActions({
      bashActions: [act1],
      parsedSpecs: [makeSpec('implement', '实现缓存模块')],
      userText: '实现缓存模块',
      repoKey: 'demo',
      roster: MOCK_ROSTER,
      livePolicy: { budgetUtility: { preset: 'economy', stickySession: true } },
      thread,
      decisionRunner: stubDecisionRunner,
      extractTaskFeaturesFn: () => ({ taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' }),
      recommendForRoleFn: () => null,
      resolveEffectiveModelLabelFn: (a, p) => ({ model: p?.model || a?.defaultModel || '' }),
      getActiveInfraCooldownsFn: () => ({})
    })
    const lockedAgent = r1[0].unified.agent.id
    assert.equal(thread.stickyRoutes.implement.agentId, lockedAgent)
    assert.equal(act1._budgetRouting.stickyHit, false)

    // Turn 2 (same phase, even if utility switches to quality): sticky lock holds to preserve cache!
    const act2 = makeAction('第二步继续实现')
    const r2 = await evaluateBatchDispatchActions({
      bashActions: [act2],
      parsedSpecs: [makeSpec('implement', '补齐单测')],
      userText: '继续补齐单测',
      repoKey: 'demo',
      roster: MOCK_ROSTER,
      livePolicy: { budgetUtility: { preset: 'quality', stickySession: true } },
      thread,
      decisionRunner: stubDecisionRunner,
      extractTaskFeaturesFn: () => ({ taskKind: 'test', scopeSize: 'medium', riskLevel: 'medium' }),
      recommendForRoleFn: () => null,
      resolveEffectiveModelLabelFn: (a, p) => ({ model: p?.model || a?.defaultModel || '' }),
      getActiveInfraCooldownsFn: () => ({})
    })
    assert.equal(r2[0].unified.authority, 'session-sticky')
    assert.equal(r2[0].unified.agent.id, lockedAgent)
    assert.equal(act2._budgetRouting.stickyHit, true)
    assert.equal(thread.stickyRoutes.implement.turnsReused, 1)

    // Review phase never sticks to implementer (cross_vendor_review)
    const revSticky = resolveStickySessionRoute({ thread, role: 'review', roster: MOCK_ROSTER })
    assert.equal(revSticky.hit, false)
    assert.equal(revSticky.breakReason, 'cross_vendor_review')

    // Parallel fan-out yields sticky lock to preserve multi-vendor spread
    const parSticky = resolveStickySessionRoute({ thread, role: 'implement', roster: MOCK_ROSTER, isParallelFanOut: true })
    assert.equal(parSticky.hit, false)
    assert.equal(parSticky.breakReason, 'parallel_fanout')

    // Upstream infra cooldown breaks sticky lock cleanly for failover
    const failSticky = resolveStickySessionRoute({
      thread,
      role: 'implement',
      roster: MOCK_ROSTER,
      recentInfraFailures: { [lockedAgent]: 1 }
    })
    assert.equal(failSticky.hit, false)
    assert.equal(failSticky.breakReason, 'upstream_infra_cooldown')

    // Direct recordStickySessionRoute switching to a distinct arm resets turnsReused cleanly
    const nextAgent = lockedAgent === 'codex' ? 'claude' : 'codex'
    const refreshed = recordStickySessionRoute(thread, { role: 'implement', agentId: nextAgent, model: 'opus', effort: 'high' })
    assert.equal(refreshed.armKey, `${nextAgent}@high`)
    assert.equal(refreshed.turnsReused, 0)
  })

  it('auto-escalates low-confidence non-trivial tasks to flagship/high and guards trivial chores from waste', () => {
    const escalated = routeWithBudgetUtility({
      role: 'implement',
      features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' },
      stepPrompt: '处理跨模块状态迁移',
      roster: MOCK_ROSTER,
      budgetUtility: {
        preset: 'economy',
        autoEscalateLowConfidence: true,
        confidenceEscalationThreshold: 0.92 // force low-confidence trigger
      }
    })
    assert.equal(escalated.lowConfidence, true)
    assert.equal(escalated.escalated, true)
    assert.equal(escalated.escalationReason, 'low_confidence_flagship_guard')
    assert.equal(escalated.requiresVerification, true)
    assert.equal(escalated.chosen.effort, 'high')
    assert.ok(['flagship', 'standard'].includes(escalated.chosen.costTier))

    // Trivial chore must NEVER escalate to flagship even under high threshold
    const trivial = routeWithBudgetUtility({
      role: 'implement',
      features: { taskKind: 'docs', scopeSize: 'small', riskLevel: 'low' },
      stepPrompt: '改个文案并清理残留注释',
      roster: MOCK_ROSTER,
      budgetUtility: {
        preset: 'economy',
        autoEscalateLowConfidence: true,
        confidenceEscalationThreshold: 0.92
      }
    })
    assert.equal(trivial.difficulty, 'low')
    assert.equal(trivial.escalated, false)
    assert.equal(trivial.chosen.costTier, 'economy')
  })

  it('builds zero-training memfw Flywheel experience drafts ONLY for verified flagship/escalated passes', () => {
    const unverified = buildFlywheelExperienceDraft({
      domain: 'memfw',
      taskKind: 'debug',
      difficulty: 'high',
      armKey: 'claude@high',
      costTier: 'flagship',
      escalated: true,
      verificationReceipt: { verdict: 'FAIL' },
      patternSummary: 'Always verify manifest sha256 before mmap.'
    })
    assert.equal(unverified.eligible, false)
    assert.equal(unverified.reason, 'unverified_outcome')

    const verified = buildFlywheelExperienceDraft({
      domain: 'memfw',
      taskKind: 'debug',
      difficulty: 'high',
      armKey: 'claude@high',
      costTier: 'flagship',
      escalated: true,
      verificationReceipt: { verdict: 'PASS', receiptSha256: '8ecc0cbcab3108c99eaf30f17cca5a07' },
      patternSummary: 'Verify BM25S model_files sha256 before mmap and catch ModelIntegrityError in provider.refresh().'
    })
    assert.equal(verified.eligible, true)
    assert.equal(verified.reason, 'escalated_verified_pass')
    assert.equal(verified.draft.requiresUserConfirm, true)
    assert.equal(verified.draft.targetNextTier, 'economy')
    assert.equal(verified.draft.verificationReceiptSha256, '8ecc0cbcab3108c9')
  })

  it('harness-profile persists, merges, and rolls back per-domain budgetUtility cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v104-hp-budget-'))
    try {
      const s1 = saveHarnessProfile({
        domain: 'memfw',
        budgetUtility: { preset: 'economy', stickySession: true },
        profilesDir: dir
      })
      assert.equal(s1.ok, true)
      const eff1 = resolveEffectiveHarness({
        globalPolicy: { budgetUtility: { preset: 'balanced' } },
        profile: loadHarnessProfile({ domain: 'memfw', profilesDir: dir })
      })
      assert.equal(eff1.budgetUtility.preset, 'economy')
      assert.ok(eff1.appliedKeys.includes('budgetUtility'))

      saveHarnessProfile({
        domain: 'memfw',
        budgetUtility: { preset: 'quality', weights: { quality: 0.8, cost: 0.05, stability: 0.1, latency: 0.05 } },
        profilesDir: dir
      })
      assert.equal(loadHarnessProfile({ domain: 'memfw', profilesDir: dir }).budgetUtility.preset, 'quality')

      const rb = rollbackHarnessProfile({ domain: 'memfw', profilesDir: dir })
      assert.equal(rb.ok, true)
      assert.equal(loadHarnessProfile({ domain: 'memfw', profilesDir: dir }).budgetUtility.preset, 'economy')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
