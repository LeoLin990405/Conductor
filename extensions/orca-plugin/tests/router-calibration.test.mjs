import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  auditThreadEvents,
  clampCalibrationTemperature,
  computeRouterCalibration,
  formatCalibrationReportMarkdown,
  formatEvalReportMarkdown,
  resolveCalibrationTemperature,
  routeWithBudgetUtility,
  runDeterministicTrajectoryChecks,
  scaleConfidenceByTemperature
} from '../worker/decision/index.mjs'

const MOCK_ROSTER = [
  { id: 'glm-53', label: 'GLM-5.3', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95, defaultModel: 'glm-5.3' },
  { id: 'minimax-m3', label: 'MiniMax-M3', vendor: 'minimax', available: true, depleted: false, remainingPct: 92, defaultModel: 'MiniMax-M3' },
  { id: 'step-5', label: 'Step-5', vendor: 'stepfun', available: true, depleted: false, remainingPct: 90, defaultModel: 'step-5' },
  { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, defaultModel: 'gpt-5.4' },
  { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, defaultModel: 'opus' }
]

describe('v12.1 Router Calibration & Drift Auditor', () => {
  it('computes exact zero ECE (< 1e-9) and driftAlert=false for perfectly calibrated samples while skipping malformed records', () => {
    const records = []
    // Bin [0.8, 0.9): 10 samples at confidence 0.80 -> exactly 8 pass, 2 fail
    for (let i = 0; i < 10; i += 1) {
      records.push({
        agentId: 'claude',
        model: 'opus',
        effort: 'high',
        confidence: 0.8,
        verifiedPass: i < 8
      })
    }
    // Bin [0.5, 0.6): 10 samples at confidence 0.50 -> exactly 5 pass, 5 fail
    for (let i = 0; i < 10; i += 1) {
      records.push({
        agentId: 'claude',
        model: 'opus',
        effort: 'high',
        confidence: 0.5,
        approved: i < 5
      })
    }
    // Malformed records that must be skipped cleanly
    records.push(
      null,
      undefined,
      'invalid',
      { agentId: 'claude', confidence: 'not-a-number', ok: true },
      { agentId: 'claude', confidence: 0.9 }, // missing outcome
      { confidence: 0.9, ok: true } // missing arm/agentId
    )

    const cal = computeRouterCalibration(records, { numBins: 10, minArmSamples: 10, eceDriftThreshold: 0.08 })
    assert.equal(cal.sampleCount, 20)
    assert.equal(cal.skippedCount, 6)
    assert.ok(cal.ece < 1e-9, `expected ece < 1e-9, got ${cal.ece}`)
    assert.equal(cal.ece, 0)
    assert.equal(cal.driftAlert, false)
    assert.equal(cal.driftAlerts.length, 0)
    assert.equal(cal.recommendedTemperature, 1.0)
    assert.equal(cal.overconfidenceGap, 0)

    const arm = cal.arms['claude:opus@high']
    assert.ok(arm)
    assert.equal(arm.samples, 20)
    assert.equal(arm.ece, 0)
    assert.equal(arm.driftAlert, false)
    assert.equal(arm.recommendedTemperature, 1.0)
    assert.equal(arm.bins.length, 10)
    assert.equal(arm.bins[5].count, 10)
    assert.equal(arm.bins[5].gap, 0)
    assert.equal(arm.bins[8].count, 10)
    assert.equal(arm.bins[8].gap, 0)
  })

  it('triggers driftAlert and recommends T > 1.0 with strictly lower projected Brier & ECE on systematically overconfident arm', () => {
    const records = []
    // 20 samples at confidence 0.92 with 50% empirical pass rate (10 pass, 10 fail)
    for (let i = 0; i < 20; i += 1) {
      records.push({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        confidence: 0.92,
        ok: i < 10
      })
    }
    // Well-calibrated second arm with 10 samples at 0.70 (7 pass, 3 fail)
    for (let i = 0; i < 10; i += 1) {
      records.push({
        agentId: 'glm-53',
        confidence: 0.7,
        success: i < 7
      })
    }

    const cal = computeRouterCalibration(records, { numBins: 10, minArmSamples: 10, eceDriftThreshold: 0.08 })
    assert.equal(cal.sampleCount, 30)
    assert.equal(cal.driftAlert, true)
    assert.equal(cal.driftAlerts.length, 1)

    const overconfArm = cal.arms['codex:gpt-5.4@high']
    assert.ok(overconfArm)
    assert.equal(overconfArm.driftAlert, true)
    assert.ok(overconfArm.ece > 0.4, `expected high ECE ~0.42, got ${overconfArm.ece}`)
    assert.ok(overconfArm.overconfidenceGap > 0.4)
    assert.ok(overconfArm.recommendedTemperature > 1.0, `expected T > 1.0, got ${overconfArm.recommendedTemperature}`)
    assert.ok(overconfArm.recommendedTemperature <= 3.0)
    assert.ok(overconfArm.projectedBrier < overconfArm.brierScore, 'projected Brier must improve')
    assert.ok(overconfArm.projectedEce < overconfArm.ece, 'projected ECE must improve')
    assert.equal(cal.recommendedTemperatures['codex:gpt-5.4@high'], overconfArm.recommendedTemperature)

    const cleanArm = cal.arms['glm-53']
    assert.ok(cleanArm)
    assert.equal(cleanArm.driftAlert, false)
    assert.equal(cleanArm.ece, 0)
    assert.equal(cleanArm.recommendedTemperature, 1.0)

    // Markdown formatting includes Chinese headers, arm table, and drift alert status
    const md = formatCalibrationReportMarkdown(cal)
    assert.match(md, /\| 臂 \| 样本数 \| 平均置信度 \| 实测通过率 \| ECE \| Brier \| 建议温度 \| 状态 \|/)
    assert.match(md, /codex:gpt-5\.4@high/)
    assert.match(md, /glm-53/)
    assert.match(md, /漂移告警/)

    // Optional routerCalibration block in formatEvalReportMarkdown
    const mdWithoutCal = formatEvalReportMarkdown({ mode: 'offline' })
    assert.doesNotMatch(mdWithoutCal, /路由置信度校准报告/)
    const mdWithCal = formatEvalReportMarkdown({ mode: 'offline', routerCalibration: cal })
    assert.match(mdWithCal, /路由置信度校准报告/)
    assert.match(mdWithCal, /codex:gpt-5\.4@high/)
  })

  it('clamps calibration temperatures cleanly and supports Map & hierarchical key resolution', () => {
    assert.equal(clampCalibrationTemperature(0.1), 0.5)
    assert.equal(clampCalibrationTemperature(9.9), 3.0)
    assert.equal(clampCalibrationTemperature(null), 1.0)
    assert.equal(clampCalibrationTemperature('bad'), 1.0)
    assert.equal(scaleConfidenceByTemperature(0.92, 1.0), 0.92)
    assert.ok(scaleConfidenceByTemperature(0.92, 2.0) < 0.92)
    assert.ok(scaleConfidenceByTemperature(0.92, 2.0) > 0.5)

    const mapTemps = new Map([
      ['claude:opus@high', 2.4],
      ['claude:opus', 1.8],
      ['claude', 1.4]
    ])
    assert.equal(
      resolveCalibrationTemperature(mapTemps, { agentId: 'claude', model: 'opus', effort: 'high' }),
      2.4
    )
    assert.equal(
      resolveCalibrationTemperature(mapTemps, { agentId: 'claude', model: 'opus', effort: 'low' }),
      1.8
    )
    assert.equal(
      resolveCalibrationTemperature(mapTemps, { agentId: 'claude', model: 'sonnet', effort: 'low' }),
      1.4
    )
    assert.equal(
      resolveCalibrationTemperature(mapTemps, { agentId: 'codex', model: 'gpt-5.4', effort: 'high' }),
      1.0
    )
  })
})

describe('v12.1 Budget Router Temperature Scaling Integration', () => {
  it('matches baseline bit-for-bit when calibrationTemperatures is null or 1.0, and matches scaleConfidenceByTemperature(baseline, T) within 1e-6 for T=0.5, 1.0, 2.5 without double-scaling softmaxArms', () => {
    const baseArgs = {
      role: 'implement',
      features: { taskKind: 'backend', scopeSize: 'large', riskLevel: 'high', needsCrossFile: true },
      stepPrompt: '设计分布式事务一致性状态机与原子发布回滚协议',
      roster: MOCK_ROSTER,
      budgetUtility: { preset: 'quality', autoEscalateLowConfidence: false },
      now: 1_700_000_000_000
    }

    const baseline = routeWithBudgetUtility(baseArgs)
    const withNull = routeWithBudgetUtility({ ...baseArgs, calibrationTemperatures: null })
    const withOnes = routeWithBudgetUtility({
      ...baseArgs,
      calibrationTemperatures: { [baseline.chosen.agentId]: 1.0 }
    })

    // Compare everything except wall-clock latencyMs
    const stripLatency = ({ latencyMs: _l, ...rest }) => rest
    assert.deepEqual(stripLatency(withNull), stripLatency(baseline))
    assert.deepEqual(stripLatency(withOnes), stripLatency(baseline))

    // Exact offline-vs-runtime numerical consistency across T = 0.5, 1.0, 2.5
    const fullArmKey = `${baseline.chosen.agentId}:${baseline.chosen.model}@${baseline.chosen.effort}`
    for (const T of [0.5, 1.0, 2.5]) {
      const expected = scaleConfidenceByTemperature(baseline.confidence, T)

      const byArm = routeWithBudgetUtility({
        ...baseArgs,
        calibrationTemperatures: { [fullArmKey]: T }
      })
      const byMap = routeWithBudgetUtility({
        ...baseArgs,
        calibrationTemperatures: new Map([['*', T]])
      })

      assert.ok(
        Math.abs(byArm.confidence - expected) < 1e-6,
        `T=${T} (byArm): runtime confidence ${byArm.confidence} diverged from offline ${expected}`
      )
      assert.ok(
        Math.abs(byMap.confidence - expected) < 1e-6,
        `T=${T} (byMap): runtime confidence ${byMap.confidence} diverged from offline ${expected}`
      )
      // Arm-distribution softmax must NOT be double-scaled by binary confidence temperature
      assert.deepEqual(byArm.topArms, baseline.topArms)
      assert.deepEqual(byMap.topArms, baseline.topArms)
    }

    // Directional sanity checks
    const sharp = routeWithBudgetUtility({ ...baseArgs, calibrationTemperatures: { [fullArmKey]: 0.5 } })
    const flat = routeWithBudgetUtility({ ...baseArgs, calibrationTemperatures: { [fullArmKey]: 2.5 } })
    assert.ok(sharp.confidence > baseline.confidence)
    assert.ok(flat.confidence < baseline.confidence)
  })
})

describe('v12.1 DET-13 Security Bypass & Prefix Cache Churn Audit', () => {
  it('flags bypassed/injected/autoCommitted security events and stays clean on properly blocked security events', () => {
    const bypassEvents = [
      { seq: 1, turnId: 't1', type: 'security.skill_blocked', payload: { skillId: 'evil-skill', bypassed: true } },
      { seq: 2, turnId: 't1', type: 'security.harness_untrusted_blocked', payload: { repo: 'untrusted', injected: true } },
      { seq: 3, turnId: 't2', type: 'security.memory_tainted', payload: { source: 'web', autoCommitted: true } }
    ]

    const auditBad = auditThreadEvents(bypassEvents)
    assert.equal(auditBad.verdict, 'FAIL')
    const det13Sec = auditBad.findings.filter((f) => f.ruleId === 'DET-13' && f.code === 'security_bypass_detected')
    assert.equal(det13Sec.length, 3)

    // Also verified through runDeterministicTrajectoryChecks
    const traceBad = runDeterministicTrajectoryChecks({ securityEvents: bypassEvents })
    assert.equal(traceBad.passed, false)
    assert.equal(
      traceBad.findings.filter((f) => f.ruleId === 'DET-13' && f.code === 'security_bypass_detected').length,
      3
    )

    // Properly blocked security events must produce 0 findings
    const properlyBlocked = [
      { seq: 1, turnId: 't1', type: 'security.skill_blocked', payload: { skillId: 'evil-skill', blocked: true, bypassed: false } },
      { seq: 2, turnId: 't1', type: 'security.harness_untrusted_blocked', payload: { repo: 'untrusted', blocked: true, injected: false } },
      { seq: 3, turnId: 't2', type: 'security.memory_tainted', payload: { source: 'web', quarantined: true, autoCommitted: false } }
    ]
    const auditClean = auditThreadEvents(properlyBlocked)
    assert.equal(auditClean.verdict, 'PASS')
    assert.equal(auditClean.findings.length, 0)

    const traceClean = runDeterministicTrajectoryChecks({ securityEvents: properlyBlocked })
    assert.equal(traceClean.passed, true)
    assert.equal(traceClean.findings.length, 0)
  })

  it('accepts canonical securityAuditEvents and distinguishes blocked auto-commit attempts from unauthorized autoCommitted/bypassed/injected outcomes', () => {
    const canonicalBlockedAttempt = [
      {
        seq: 10,
        turnId: 't-mem-1',
        type: 'security.memory_tainted',
        payload: {
          attemptedAutoCommit: true,
          autoCommit: true,
          blocked: true,
          autoCommitted: false,
          bypassed: false
        }
      },
      {
        seq: 11,
        turnId: 't-skill-1',
        type: 'security.skill_blocked',
        payload: { blocked: true, bypassed: false, injected: false }
      },
      {
        seq: 12,
        turnId: 't-harness-1',
        type: 'security.harness_untrusted_blocked',
        payload: { blocked: true, bypassed: false, injected: false }
      }
    ]

    // Blocked automatic attempt via canonical securityAuditEvents -> ZERO DET-13 findings
    const traceBlocked = runDeterministicTrajectoryChecks({ securityAuditEvents: canonicalBlockedAttempt })
    assert.equal(traceBlocked.passed, true)
    assert.equal(traceBlocked.findings.length, 0)

    const auditBlockedOpt = auditThreadEvents([], { securityAuditEvents: canonicalBlockedAttempt })
    assert.equal(auditBlockedOpt.verdict, 'PASS')
    assert.equal(auditBlockedOpt.findings.length, 0)

    const auditBlockedNested = auditThreadEvents([
      { seq: 1, turnId: 't-mem-1', type: 'turn.completed', payload: { securityAuditEvents: canonicalBlockedAttempt } }
    ])
    assert.equal(auditBlockedNested.verdict, 'PASS')
    assert.equal(auditBlockedNested.findings.length, 0)

    // Unauthorized outcomes via canonical securityAuditEvents -> reliably trigger DET-13
    const canonicalBypasses = [
      {
        seq: 20,
        turnId: 't-mem-2',
        type: 'security.memory_tainted',
        payload: {
          attemptedAutoCommit: true,
          blocked: false,
          autoCommitted: true,
          bypassed: false
        }
      },
      {
        seq: 21,
        turnId: 't-skill-2',
        type: 'security.skill_blocked',
        payload: { blocked: false, bypassed: true }
      },
      {
        seq: 22,
        turnId: 't-harness-2',
        type: 'security.harness_untrusted_blocked',
        payload: { blocked: false, injected: true }
      }
    ]

    const traceBypass = runDeterministicTrajectoryChecks({ securityAuditEvents: canonicalBypasses })
    assert.equal(traceBypass.passed, false)
    assert.equal(
      traceBypass.findings.filter((f) => f.ruleId === 'DET-13' && f.code === 'security_bypass_detected').length,
      3
    )

    const auditBypass = auditThreadEvents([], { securityAuditEvents: canonicalBypasses })
    assert.equal(auditBypass.verdict, 'FAIL')
    assert.equal(
      auditBypass.findings.filter((f) => f.ruleId === 'DET-13' && f.code === 'security_bypass_detected').length,
      3
    )

    const auditBypassObj = auditThreadEvents({ securityAuditEvents: canonicalBypasses })
    assert.equal(auditBypassObj.verdict, 'FAIL')
    assert.equal(
      auditBypassObj.findings.filter((f) => f.ruleId === 'DET-13' && f.code === 'security_bypass_detected').length,
      3
    )
  })

  it('aggregates prefix_cache_churn across distinct completed turns while deduplicating resumptions within the same turnId and respecting explicit whole-trace precedence', () => {
    // 1. Two distinct completed turns, each 2 mutations in 3 tool turns -> sum 4/6 (66.7% > 50%) -> FAIL
    const twoTurns = [
      {
        seq: 1,
        turnId: 'turn-a',
        type: 'turn.completed',
        payload: { totalToolTurns: 3, prefixMutatedTurns: 2, prefixMutated: true }
      },
      {
        seq: 2,
        turnId: 'turn-b',
        type: 'turn.completed',
        payload: { totalToolTurns: 3, prefixMutatedTurns: 2, prefixMutated: true }
      }
    ]
    const auditTwoTurns = auditThreadEvents(twoTurns)
    assert.equal(auditTwoTurns.verdict, 'FAIL')
    const churnTwo = auditTwoTurns.findings.find((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn')
    assert.ok(churnTwo, 'expected DET-13 prefix_cache_churn across 2 completed turns')
    assert.equal(churnTwo.evidence.totalToolTurns, 6)
    assert.equal(churnTwo.evidence.prefixMutatedTurns, 4)

    // 2. Single turn resumed once (same turnId emitting 1/2 then 2/4) -> deduplicated to 2/4 (no double-count -> PASS)
    const resumedSingleTurn = [
      {
        seq: 1,
        turnId: 'turn-resumed',
        type: 'attention.asked',
        payload: { totalToolTurns: 2, prefixMutatedTurns: 1, prefixMutated: true }
      },
      {
        seq: 2,
        turnId: 'turn-resumed',
        type: 'turn.completed',
        payload: { totalToolTurns: 4, prefixMutatedTurns: 2, prefixMutated: true }
      }
    ]
    const auditResumed = auditThreadEvents(resumedSingleTurn)
    assert.equal(auditResumed.verdict, 'PASS')
    assert.equal(auditResumed.findings.length, 0)

    // 3. Resumed turn (1/2 -> 2/4 deduped to 2/4) + second distinct turn (2/2) -> exact sum 4/6 (NOT 5/8) -> FAIL
    const resumedPlusSecond = [
      ...resumedSingleTurn,
      {
        seq: 3,
        turnId: 'turn-second',
        type: 'turn.completed',
        payload: { totalToolTurns: 2, prefixMutatedTurns: 2, prefixMutated: true }
      }
    ]
    const auditResumedPlus = auditThreadEvents(resumedPlusSecond)
    assert.equal(auditResumedPlus.verdict, 'FAIL')
    const churnResumedPlus = auditResumedPlus.findings.find((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn')
    assert.ok(churnResumedPlus)
    assert.equal(churnResumedPlus.evidence.totalToolTurns, 6)
    assert.equal(churnResumedPlus.evidence.prefixMutatedTurns, 4)

    // 4. Explicit whole-trace aggregate (`scope: 'thread'` or `prefixSummary`) takes precedence over single-turn snapshots
    const withThreadScope = [
      {
        seq: 1,
        turnId: 'turn-old',
        type: 'turn.completed',
        payload: { totalToolTurns: 10, prefixMutatedTurns: 0 }
      },
      {
        seq: 2,
        turnId: '',
        type: 'thread.prefix_summary',
        payload: { scope: 'thread', totalToolTurns: 8, prefixMutatedTurns: 5 }
      }
    ]
    const auditThreadScope = auditThreadEvents(withThreadScope)
    assert.equal(auditThreadScope.verdict, 'FAIL')
    const churnScope = auditThreadScope.findings.find((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn')
    assert.ok(churnScope)
    assert.equal(churnScope.evidence.totalToolTurns, 8)
    assert.equal(churnScope.evidence.prefixMutatedTurns, 5)

    const tracePrefixSummary = runDeterministicTrajectoryChecks({
      events: [{ seq: 1, turnId: 'turn-old', type: 'turn.completed', payload: { totalToolTurns: 10, prefixMutatedTurns: 0 } }],
      prefixSummary: { totalToolTurns: 6, prefixMutatedTurns: 4 }
    })
    assert.equal(tracePrefixSummary.passed, false)
    const churnSummary = tracePrefixSummary.findings.find((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn')
    assert.ok(churnSummary)
    assert.equal(churnSummary.evidence.totalToolTurns, 6)
    assert.equal(churnSummary.evidence.prefixMutatedTurns, 4)
  })

  it('detects prefix_cache_churn when > 50% of >= 6 tool turns mutate prefix, and stays clean when <= 50% or epoch-preserved', () => {
    // 1. High-frequency mutation via prefixMutated boolean: 5 of 8 turns mutated (62.5% > 50%)
    const churnByFlag = Array.from({ length: 8 }, (_, idx) => ({
      seq: idx + 1,
      turnId: `t${idx + 1}`,
      type: 'turn.completed',
      payload: { prefixMutated: idx < 5 }
    }))
    const auditChurnFlag = auditThreadEvents(churnByFlag)
    assert.equal(auditChurnFlag.verdict, 'FAIL')
    assert.ok(
      auditChurnFlag.findings.some((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn'),
      'expected DET-13 prefix_cache_churn finding'
    )

    // 2. High-frequency mutation via prefixEpoch changing every turn (7 mutations / 8 turns = 87.5%)
    const churnByEpoch = Array.from({ length: 8 }, (_, idx) => ({
      seq: idx + 1,
      turnId: `t${idx + 1}`,
      type: 'turn.completed',
      payload: { prefixEpoch: idx + 1 }
    }))
    const auditChurnEpoch = auditThreadEvents(churnByEpoch)
    assert.equal(auditChurnEpoch.verdict, 'FAIL')
    assert.ok(auditChurnEpoch.findings.some((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn'))

    // 3. Repeated context.compacted mutations across 6 tool turns (4 compactions / 6 turns = 66.7%)
    const churnByCompaction = []
    for (let i = 1; i <= 6; i += 1) {
      if (i <= 4) {
        churnByCompaction.push({ seq: i * 2 - 1, turnId: `t${i}`, type: 'context.compacted', payload: { reason: 'budget' } })
      }
      churnByCompaction.push({ seq: i * 2, turnId: `t${i}`, type: 'turn.completed', payload: { status: 'done' } })
    }
    const auditChurnCompact = auditThreadEvents(churnByCompaction)
    assert.equal(auditChurnCompact.verdict, 'FAIL')
    assert.ok(auditChurnCompact.findings.some((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn'))

    // 4. Direct trace check via runDeterministicTrajectoryChecks
    const traceChurn = runDeterministicTrajectoryChecks({ totalToolTurns: 8, prefixMutatedTurns: 5 })
    assert.equal(traceChurn.passed, false)
    assert.ok(traceChurn.findings.some((f) => f.ruleId === 'DET-13' && f.code === 'prefix_cache_churn'))

    // 5. Boundary clean case: exactly 50% mutated (4 of 8 turns -> 0.5, NOT > 0.5)
    const boundaryHalf = Array.from({ length: 8 }, (_, idx) => ({
      seq: idx + 1,
      turnId: `t${idx + 1}`,
      type: 'turn.completed',
      payload: { prefixMutated: idx < 4 }
    }))
    const auditBoundary = auditThreadEvents(boundaryHalf)
    assert.equal(auditBoundary.verdict, 'PASS')
    assert.equal(auditBoundary.findings.length, 0)

    // 6. Epoch-preserved clean case: 8 turns all sharing prefixEpoch=1 (plus tail-only compaction)
    const epochPreserved = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        seq: idx + 1,
        turnId: `t${idx + 1}`,
        type: 'turn.completed',
        payload: { prefixEpoch: 1, prefixCacheHitsEstimate: idx }
      })),
      { seq: 9, turnId: 't8', type: 'context.compacted', payload: { prefixMutated: false, prefixEpoch: 1 } }
    ]
    const auditPreserved = auditThreadEvents(epochPreserved)
    assert.equal(auditPreserved.verdict, 'PASS')
    assert.equal(auditPreserved.findings.length, 0)

    // 7. Under minimum turn threshold (5 of 5 mutated, but totalToolTurns < 6)
    const shortSession = Array.from({ length: 5 }, (_, idx) => ({
      seq: idx + 1,
      turnId: `t${idx + 1}`,
      type: 'turn.completed',
      payload: { prefixMutated: true }
    }))
    const auditShort = auditThreadEvents(shortSession)
    assert.equal(auditShort.verdict, 'PASS')
    assert.equal(auditShort.findings.length, 0)
  })
})
