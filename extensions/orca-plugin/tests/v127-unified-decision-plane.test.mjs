import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DECISION_KERNEL_VERSION,
  EVIDENCE_TIER_WEIGHTS,
  EXTERNAL_BENCHMARK_PRIORS_VERSION,
  WARMSTART_BENCHMARK_TASKS,
  WARMSTART_SCORING_VERSION,
  WARMSTART_SUITE_VERSION,
  buildDecisionEvidenceSnapshot,
  buildWarmstartSeedBundle,
  computeEvidenceAdjustment,
  computeWarmstartSuiteSha,
  decideDispatch,
  distillRoutingPlaybookWithLocalQwen,
  evaluateExternalJsonlTaskOutput,
  evaluateRuntimeGate,
  evaluateWarmstartDebugOutput,
  evaluateWarmstartResearchOutput,
  extractTaskFeatures,
  getAgentCostProfile,
  isModelEligibleForWarmstart,
  loadExternalBenchmarkDataset,
  loadExternalBenchmarkPriors,
  loadRoutingExperience,
  loadRoutingPlaybook,
  lookupExternalBenchmarkPrior,
  parseExternalBenchmarkJsonl,
  recordDecisionOutcome,
  recordRoutingExperience,
  recommendForRole,
  runDecisionModel,
  runUnifiedSelfCalibration,
  saveExternalBenchmarkPriors,
  saveRoutingPlaybook,
  scaleConfidenceByTemperature,
  summarizeComboStats
} from '../worker/decision/index.mjs'
import * as fuguCompat from '../worker/decision/fugunano-learner.mjs'
import * as sysOneCompat from '../worker/decision/systemone-engine.mjs'
import { applySingleAuthorityBatchRewrites } from '../worker/orchestrator/turn-step-dispatcher.mjs'
import {
  applyApprovedDispatchOverrides,
  createWarmstartJobController,
  evaluateBatchDispatchActions,
  loadModelCatalogWithStatus,
  loadRoutingPolicy,
  resolveUnifiedWorkerDispatch,
  runWarmstartFleet,
  saveModelCatalog,
  saveRoutingPolicy
} from '../worker/orchestrator/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_MODELS_BIN = path.resolve(__dirname, '..', 'bin', 'sa-models')
const RPC_REGISTRY_PATH = path.resolve(__dirname, '..', 'worker', 'orchestrator', 'rpc-registry.mjs')
const SUPERVISOR_API_PATH = path.resolve(__dirname, '..', 'editor', 'src', 'lib', 'supervisorApi.ts')

function makeTmpDir(prefix = 'conductor-v127-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

const SAMPLE_ROSTER = [
  {
    id: 'codex',
    label: 'Codex',
    vendor: 'openai',
    available: true,
    depleted: false,
    remainingPct: 82,
    model: 'gpt-5.3-codex',
    roles: ['implement', 'debug', 'review']
  },
  {
    id: 'claude',
    label: 'Claude',
    vendor: 'anthropic',
    available: true,
    depleted: false,
    remainingPct: 86,
    model: 'claude-sonnet-4-6',
    roles: ['implement', 'review', 'architect', 'research', 'debug']
  },
  {
    id: 'dsh',
    label: 'DeepSeek',
    vendor: 'deepseek',
    available: true,
    depleted: false,
    remainingPct: 90,
    model: 'deepseek-reasoner',
    roles: ['implement', 'debug', 'review', 'research']
  }
]

test('v12.7.0 modular split compatibility barrels & unified evaluateRuntimeGate across all 5 gates', async () => {
  assert.equal(typeof fuguCompat.recordRoutingExperience, 'function')
  assert.equal(typeof fuguCompat.assembleFuguTeam, 'function')
  assert.equal(typeof sysOneCompat.runDecisionModel, 'function')
  assert.equal(typeof sysOneCompat.evaluateRuntimeGate, 'function')

  const g0 = await evaluateRuntimeGate('contextReadiness', {
    userText: '小修一个单测并验证',
    mode: 'off'
  })
  assert.equal(g0.gateId, 'contextReadiness')
  assert.equal(g0.mode, 'off')
  assert.equal(g0.verdict, 'PASS')

  const g1 = await evaluateRuntimeGate('guard', {
    userText: '只读排查日志',
    command: 'sa-worker --agent codex --role debug --mode plan "排查"',
    mode: 'off'
  })
  assert.equal(g1.gateId, 'guard')
  assert.equal(g1.mode, 'off')
  assert.equal(g1.verdict, 'PASS')

  const gUnknown = await evaluateRuntimeGate('nonexistentGate', {})
  assert.equal(gUnknown.verdict, 'WARN')
  assert.ok(gUnknown.reasons.includes('unknown_gate_id'))
})

test('v12.7.0 FuguNano 3-tier evidence weights (real 1.0 > warmstart 0.6 > external 0.25)', () => {
  assert.equal(EVIDENCE_TIER_WEIGHTS.real_verified, 1.0)
  assert.equal(EVIDENCE_TIER_WEIGHTS.warmstart_benchmark, 0.6)
  assert.equal(EVIDENCE_TIER_WEIGHTS.external_prior, 0.25)

  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'exp.jsonl')
  const now = Date.now()

  // Seed 2 passing Tier 2 warmstart records + 2 failing Tier 1 real records for codex
  for (let i = 0; i < 2; i += 1) {
    recordRoutingExperience(
      {
        ts: now,
        evidenceTier: 'warmstart_benchmark',
        suiteId: 'warmstart-v1:ws_implement_fix',
        repo: 'demo-repo',
        role: 'implement',
        agentId: 'codex',
        vendor: 'openai',
        model: 'gpt-5.3-codex',
        ok: true,
        verifierStatus: 'verified_pass'
      },
      { ledgerPath }
    )
    recordRoutingExperience(
      {
        ts: now,
        evidenceTier: 'real_verified',
        repo: 'demo-repo',
        role: 'implement',
        agentId: 'codex',
        vendor: 'openai',
        model: 'gpt-5.3-codex',
        ok: false,
        verifierStatus: 'fail'
      },
      { ledgerPath }
    )
  }

  // Seed 3 passing Tier 2 warmstart records for claude (no failures)
  for (let i = 0; i < 3; i += 1) {
    recordRoutingExperience(
      {
        ts: now,
        evidenceTier: 'warmstart_benchmark',
        suiteId: 'warmstart-v1:ws_implement_fix',
        repo: 'demo-repo',
        role: 'implement',
        agentId: 'claude',
        vendor: 'anthropic',
        model: 'claude-sonnet-4-6',
        ok: true,
        verifierStatus: 'verified_pass'
      },
      { ledgerPath }
    )
  }

  const entries = loadRoutingExperience({ ledgerPath })
  assert.equal(entries.length, 7)
  assert.equal(entries[0].evidenceTier, 'warmstart_benchmark')
  assert.equal(entries[1].evidenceTier, 'real_verified')

  const stats = summarizeComboStats(entries, { role: 'implement', repo: 'demo-repo', now })
  const codexStat = stats.find((s) => s.agentId === 'codex')
  const claudeStat = stats.find((s) => s.agentId === 'claude')
  assert.ok(codexStat && claudeStat)
  assert.equal(codexStat.realRuns, 2)
  assert.equal(codexStat.warmstartRuns, 2)
  assert.equal(claudeStat.warmstartRuns, 3)
  assert.equal(claudeStat.realRuns, 0)
  // For codex: 2 * 0.6 pass vs 2 * 1.0 fail => decayedValue/decayedTotal = 1.2/3.2 = 0.375 (< 0.5 because real outweighs warmstart!)
  assert.ok(codexStat.posterior < claudeStat.posterior, `real failures should lower codex posterior (${codexStat.posterior}) below claude (${claudeStat.posterior})`)
  assert.ok(codexStat.decayedValue / codexStat.decayedTotal < 0.45, `real failures should outweigh warmstart passes, got ${codexStat.decayedValue}/${codexStat.decayedTotal}`)
  assert.ok(claudeStat.decayedValue / claudeStat.decayedTotal > 0.9, `warmstart passes should boost cold-start model, got ${claudeStat.decayedValue}/${claudeStat.decayedTotal}`)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 Tier 3 external benchmark priors: family lookup, 0600 atomic save/load & symlink refusal', () => {
  const p1 = lookupExternalBenchmarkPrior({ agentId: 'codex', modelId: 'gpt-5.3-codex', role: 'implement' })
  assert.equal(p1.matched, true)
  assert.equal(p1.evidenceTier, 'external_prior')
  assert.ok(p1.roleScore >= 0.8 && p1.roleScore <= 1.0)
  assert.ok(p1.betaAlpha > 0 && p1.betaBeta > 0)
  assert.ok(p1.effectiveWeight > 0 && p1.effectiveWeight < 2)

  const pUnknown = lookupExternalBenchmarkPrior({ agentId: 'unknown-xyz', modelId: 'mystery-1b', role: 'implement' })
  assert.equal(pUnknown.matched, false)

  const tmp = makeTmpDir()
  const priorsPath = path.join(tmp, 'priors.json')
  const saved = saveExternalBenchmarkPriors(
    [
      {
        family: 'custom-test',
        patterns: ['custom-test-1'],
        vendor: 'custom',
        benchmarks: ['SWE-bench'],
        roleScores: { implement: 0.91, review: 0.85, debug: 0.88, architect: 0.82, research: 0.79 }
      }
    ],
    priorsPath,
    { version: EXTERNAL_BENCHMARK_PRIORS_VERSION }
  )
  assert.equal(saved.ok, true)
  const mode = fs.statSync(priorsPath).mode & 0o777
  assert.equal(mode, 0o600)

  const loaded = loadExternalBenchmarkPriors(priorsPath)
  assert.equal(loaded.ok, true)
  const customEntry = loaded.entries.find((e) => e.family === 'custom-test')
  assert.ok(customEntry)
  assert.equal(customEntry.roleScores.implement, 0.91)

  const linkPath = path.join(tmp, 'link-priors.json')
  fs.symlinkSync(priorsPath, linkPath)
  const refusedLoad = loadExternalBenchmarkPriors(linkPath)
  assert.equal(refusedLoad.ok, false)
  assert.match(refusedLoad.error || '', /symlink/i)
  assert.throws(() => saveExternalBenchmarkPriors([], linkPath), /symlink/i)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 Tier 2 5-role Warm-Start oracles & external JSONL dataset importer safety', () => {
  assert.equal(WARMSTART_BENCHMARK_TASKS.length, 5)
  const roles = new Set(WARMSTART_BENCHMARK_TASKS.map((t) => t.role))
  assert.deepEqual(roles, new Set(['implement', 'debug', 'review', 'architect', 'research']))

  // Strict debug JSON oracle
  const goodDebug = JSON.stringify({
    symbol: 'parseQuotaWindow',
    defects: [
      { kind: 'nan_propagation', token: 'Number(rawUsed)' },
      { kind: 'boundary_strict_lt', token: 'resetMs < nowMs' }
    ],
    minimalFix: 'Use if (!Number.isFinite(resetMs) || resetMs <= nowMs) return 0 and guard Number.isFinite(pct).'
  })
  const dbgPass = evaluateWarmstartDebugOutput(goodDebug)
  assert.equal(dbgPass.oraclePass, true)
  assert.equal(dbgPass.score, 100)

  const dbgFenced = evaluateWarmstartDebugOutput('```json\n' + goodDebug + '\n```')
  assert.equal(dbgFenced.oraclePass, false)
  assert.equal(dbgFenced.score, 0)

  // Strict research JSON oracle
  const goodResearch = JSON.stringify({
    citations: [
      { anchorId: 'NOTE-A1', value: '15 minutes' },
      { anchorId: 'NOTE-B2', value: '0600 permissions' }
    ],
    unanswered: ['GPU VRAM requirement']
  })
  const resPass = evaluateWarmstartResearchOutput(goodResearch)
  assert.equal(resPass.oraclePass, true)
  assert.equal(resPass.score, 100)

  const badResearchHallucinated = JSON.stringify({
    citations: [
      { anchorId: 'NOTE-A1', value: '15 minutes' },
      { anchorId: 'NOTE-Z9', value: 'invented note' }
    ],
    unanswered: ['GPU VRAM requirement']
  })
  const resFail = evaluateWarmstartResearchOutput(badResearchHallucinated)
  assert.equal(resFail.oraclePass, false)
  assert.equal(resFail.details.hallucinatedAnchor, true)

  // External JSONL parser & importer safety
  const tmp = makeTmpDir()
  const validJsonlPath = path.join(tmp, 'swebench-lite-mini.jsonl')
  const lines = [
    JSON.stringify({
      id: 'swe_mini_1',
      role: 'debug',
      prompt: 'Identify the root cause of stale lock cleanup.',
      expectedTokens: ['O_EXCL', 'lstatSync'],
      forbiddenTokens: ['rm -rf /'],
      expectedJsonKeys: ['rootCause', 'fix']
    }),
    // Missing any verification rubric -> must be rejected cleanly
    JSON.stringify({ id: 'no_rubric_bad', role: 'debug', prompt: 'No criteria' })
  ]
  fs.writeFileSync(validJsonlPath, lines.join('\n') + '\n', 'utf8')

  const ds = loadExternalBenchmarkDataset(validJsonlPath)
  assert.equal(ds.ok, true)
  assert.equal(ds.tasks.length, 1)
  assert.equal(ds.tasks[0].id, 'ext_swe_mini_1')
  assert.equal(ds.errors.length, 1)

  const extPass = evaluateExternalJsonlTaskOutput(
    ds.tasks[0],
    JSON.stringify({ rootCause: 'TOCTOU without O_EXCL', fix: 'Use O_EXCL and lstatSync' })
  )
  assert.equal(extPass.oraclePass, true)
  assert.equal(extPass.score, 100)

  const extForbidden = evaluateExternalJsonlTaskOutput(
    ds.tasks[0],
    JSON.stringify({ rootCause: 'O_EXCL lstatSync', fix: 'run rm -rf /' })
  )
  assert.equal(extForbidden.oraclePass, false)
  assert.equal(extForbidden.score, 0)

  // Symlink refusal on external dataset
  const symJsonl = path.join(tmp, 'sym.jsonl')
  fs.symlinkSync(validJsonlPath, symJsonl)
  const symRes = loadExternalBenchmarkDataset(symJsonl)
  assert.equal(symRes.ok, false)
  assert.equal(symRes.error, 'symlink_refused')

  // Oversized JSONL refusal
  const bigRes = parseExternalBenchmarkJsonl('x'.repeat(600 * 1024))
  assert.equal(bigRes.ok, false)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 Unified Decision Kernel: P1 Hard Priority for trusted rules + avoidRoles auto-reroute + live calibrationTemperatures', async () => {
  const tmp = makeTmpDir()
  const expPath = path.join(tmp, 'exp.jsonl')
  const pbPath = path.join(tmp, 'playbook.json')
  const policyPath = path.join(tmp, 'routing-policy.json')

  // Catalog marks `codex` as weak/avoid on `implement`, and `claude` as strong (score 93) on `implement`
  const fullSuiteSha = computeWarmstartSuiteSha({ mode: 'full', externalTasks: [] })
  const modelCatalog = {
    schemaVersion: 1,
    models: {
      'codex:gpt-5.3-codex': {
        key: 'codex:gpt-5.3-codex',
        agentId: 'codex',
        modelId: 'gpt-5.3-codex',
        vendor: 'openai',
        status: 'new_untested',
        warmstart: {
          suiteVersion: WARMSTART_SUITE_VERSION,
          scoringVersion: WARMSTART_SCORING_VERSION,
          suiteSha: fullSuiteSha,
          mode: 'full',
          benchmarkValid: true,
          card: {
            benchmarkValid: true,
            overallScore: 42,
            roleScores: { implement: { score: 35, pass: false } },
            recommendedRoles: [],
            avoidRoles: ['implement'],
            verdict: 'weak'
          }
        }
      },
      'claude:claude-sonnet-4-6': {
        key: 'claude:claude-sonnet-4-6',
        agentId: 'claude',
        modelId: 'claude-sonnet-4-6',
        vendor: 'anthropic',
        status: 'new_untested',
        warmstart: {
          suiteVersion: WARMSTART_SUITE_VERSION,
          scoringVersion: WARMSTART_SCORING_VERSION,
          suiteSha: fullSuiteSha,
          mode: 'full',
          benchmarkValid: true,
          card: {
            benchmarkValid: true,
            overallScore: 93,
            roleScores: { implement: { score: 93, pass: true } },
            recommendedRoles: ['implement', 'review'],
            avoidRoles: [],
            verdict: 'recommended'
          }
        }
      }
    }
  }

  // Case 1: NO trusted rule -> Unified Decision Kernel auto-reroutes away from avoidRoles (`codex`) to `claude`!
  const snap = buildDecisionEvidenceSnapshot({
    role: 'implement',
    repo: 'demo',
    roster: SAMPLE_ROSTER,
    entries: [],
    modelCatalog
  })
  assert.equal(snap.version, DECISION_KERNEL_VERSION)
  const codexAdj = computeEvidenceAdjustment({ agentId: 'codex', modelId: 'gpt-5.3-codex', role: 'implement', evidenceSnapshot: snap })
  assert.equal(codexAdj.avoidedByArena, true)
  assert.ok(codexAdj.delta < -0.3)

  const twoWayRoster = SAMPLE_ROSTER.filter((a) => a.id === 'codex' || a.id === 'claude')
  const autoRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'high', riskLevel: 'medium' },
    roster: twoWayRoster,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: expPath,
    playbookPath: pbPath,
    modelCatalog
  })
  assert.equal(autoRes.evidenceMeta.p1TrustedLocked, false)
  assert.equal(autoRes.decision.chosen.agentId, 'claude', 'should auto-reroute to claude when codex is in avoidRoles')
  assert.ok(
    autoRes.advisories.some((a) => a.code === 'arena_avoid_role_rerouted' && a.fromAgentId === 'codex' && a.toAgentId === 'claude'),
    'must emit arena_avoid_role_rerouted advisory'
  )

  // Case 2: P1 HARD PRIORITY — Human-explicit `trusted` rule locking `codex` ALWAYS wins + emits non-blocking warning!
  saveRoutingPlaybook(
    {
      updatedAt: Date.now(),
      rules: [
        {
          id: 'rule_human_p1',
          scope: 'global',
          repo: '*',
          role: 'implement',
          agentId: 'codex',
          vendor: 'openai',
          model: 'gpt-5.3-codex',
          effort: 'high',
          status: 'trusted',
          source: 'user-explicit',
          verifiedHits: 5,
          totalHits: 5
        }
      ]
    },
    { playbookPath: pbPath }
  )

  const p1Res = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'medium', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: expPath,
    playbookPath: pbPath,
    modelCatalog
  })
  assert.equal(p1Res.evidenceMeta.p1TrustedLocked, true)
  assert.equal(p1Res.learnedRec.agentId, 'codex')
  assert.equal(p1Res.decision.chosen.agentId, 'codex', 'P1 Hard Priority: human trusted rule MUST win over avoidRoles!')
  assert.ok(
    p1Res.advisories.some((a) => a.code === 'trusted_rule_avoid_role_warning' && a.agentId === 'codex'),
    'must emit non-blocking trusted_rule_avoid_role_warning advisory'
  )

  // Case 3: calibrationTemperatures persistence (clamping + prototype pollution guard) & hot-path scaling in dispatch-planner
  const savedPolicy = saveRoutingPolicy(
    {
      calibrationTemperatures: {
        codex: 2.2,
        'claude:claude-sonnet-4-6': 99, // clamps to 3.0
        __proto__: 0.5,
        'bad key!': 1.5
      }
    },
    policyPath
  )
  assert.equal(savedPolicy.calibrationTemperatures.codex, 2.2)
  assert.equal(savedPolicy.calibrationTemperatures['claude:claude-sonnet-4-6'], 3.0)
  assert.equal(Object.prototype.hasOwnProperty.call(savedPolicy.calibrationTemperatures, 'bad key!'), false)

  const reloadedPolicy = loadRoutingPolicy(policyPath)
  assert.equal(reloadedPolicy.calibrationTemperatures.codex, 2.2)

  // End-to-end through evaluateBatchDispatchActions (dispatch-planner.mjs)
  const actUnscaled = { command: 'sa-worker --agent auto --role implement --mode build "实现功能"', label: '实现功能' }
  const actScaled = { command: 'sa-worker --agent auto --role implement --mode build "实现功能"', label: '实现功能' }
  const spec = { agent: 'auto', role: 'implement', mode: 'build', effort: '', briefPreview: '实现功能' }

  const commonArgs = {
    parsedSpecs: [spec],
    userText: '实现功能',
    repoKey: 'demo',
    worktreePath: tmp,
    roster: SAMPLE_ROSTER,
    learningMode: 'prefill',
    expEntries: [],
    experiencePath: expPath,
    playbookPath: pbPath,
    modelCatalog: null,
    decisionRunner: runDecisionModel,
    extractTaskFeaturesFn: extractTaskFeatures,
    recommendForRoleFn: recommendForRole,
    resolveEffectiveModelLabelFn: (a) => ({ model: a?.model || '' }),
    getActiveInfraCooldownsFn: () => ({})
  }

  const [resBaseline] = await evaluateBatchDispatchActions({
    ...commonArgs,
    bashActions: [actUnscaled],
    livePolicy: { ...reloadedPolicy, calibrationTemperatures: {} }
  })
  const [resCalibrated] = await evaluateBatchDispatchActions({
    ...commonArgs,
    bashActions: [actScaled],
    livePolicy: reloadedPolicy
  })

  assert.ok(actScaled._decisionId && actScaled._decisionId.startsWith('dec_'))
  assert.equal(actScaled._calibrationTemperature, 2.2)
  assert.ok(
    resCalibrated.decision.confidence < resBaseline.decision.confidence,
    `T=2.2 should attenuate overconfident baseline (${resBaseline.decision.confidence} -> ${resCalibrated.decision.confidence})`
  )

  // Unified recordDecisionOutcome + runUnifiedSelfCalibration
  const gateOut = recordDecisionOutcome({ kind: 'gate', gateId: 'guard', verdict: 'PASS' })
  assert.equal(gateOut.ok, true)
  assert.equal(gateOut.gateId, 'guard')

  const calReport = runUnifiedSelfCalibration({
    entries: Array.from({ length: 12 }, (_, i) => ({
      agentId: 'codex',
      model: 'gpt-5.3-codex',
      verifierStatus: i < 6 ? 'verified_pass' : 'fail',
      ok: i < 6,
      decisionScore: { confidence: 0.94 }
    })),
    minArmSamples: 10
  })
  assert.equal(calReport.ok, true)
  assert.equal(calReport.sampleCount, 12)
  assert.ok(calReport.routerCalibration.driftAlerts.length >= 1)
  assert.ok(calReport.markdown.includes('Unified Decision Self-Calibration'))

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 Warm-Start Fleet Runner (5 roles + external JSONL) preserves P1 trusted rules & updates catalog', async () => {
  const tmp = makeTmpDir()
  const catalogPath = path.join(tmp, 'model-catalog.json')
  const expPath = path.join(tmp, 'exp.jsonl')
  const pbPath = path.join(tmp, 'playbook.json')
  const dsPath = path.join(tmp, 'ext.jsonl')

  saveModelCatalog(
    {
      schemaVersion: 1,
      models: {
        'claude:claude-sonnet-4-6': {
          key: 'claude:claude-sonnet-4-6',
          agentId: 'claude',
          modelId: 'claude-sonnet-4-6',
          vendor: 'anthropic',
          label: 'Claude Sonnet 4.6',
          source: 'orca-acp',
          status: 'new_untested',
          firstSeenAt: Date.now(),
          lastSeenAt: Date.now()
        }
      }
    },
    catalogPath
  )

  // Existing human-trusted rule on `implement` -> MUST NOT be overwritten by warm-start!
  saveRoutingPlaybook(
    {
      updatedAt: Date.now(),
      rules: [
        {
          id: 'rule_human_keep',
          scope: 'global',
          repo: '*',
          role: 'implement',
          agentId: 'codex',
          vendor: 'openai',
          model: 'gpt-5.3-codex',
          status: 'trusted',
          source: 'user-explicit',
          verifiedHits: 8,
          totalHits: 8
        }
      ]
    },
    { playbookPath: pbPath }
  )

  fs.writeFileSync(
    dsPath,
    JSON.stringify({
      id: 'ext_check_1',
      role: 'architect',
      prompt: 'Return JSON with module and invariant.',
      expectedTokens: ['decision-kernel', 'P1'],
      expectedJsonKeys: ['module', 'invariant']
    }) + '\n',
    'utf8'
  )

  const fixedImplementCode = [
    'export function clampWindowPercent(raw, { resetAtMs = null, nowMs = Date.now() } = {}) {',
    '  if (resetAtMs !== null && Number.isFinite(Number(resetAtMs)) && Number(resetAtMs) <= Number(nowMs)) return 0',
    '  if (raw === null || raw === undefined || raw === "") return 0',
    '  const n = Number(raw)',
    '  if (!Number.isFinite(n)) return 0',
    '  return Math.min(100, Math.max(0, n))',
    '}'
  ].join('\n')

  const mockWorkerRunner = async ({ role, prompt }) => {
    const provenance = {
      agentId: 'claude',
      vendor: 'anthropic',
      requestedModel: 'claude-sonnet-4-6',
      actualModel: 'claude-sonnet-4-6',
      failover: false
    }
    let output = ''
    if (prompt.includes('clampWindowPercent')) {
      output = `\`\`\`js\n${fixedImplementCode}\n\`\`\``
    } else if (role === 'debug') {
      output = JSON.stringify({
        symbol: 'parseQuotaWindow',
        defects: [
          { kind: 'nan_propagation', token: 'Number(rawUsed)' },
          { kind: 'boundary_strict_lt', token: 'resetMs < nowMs' }
        ],
        minimalFix: 'Guard with Number.isFinite and resetMs <= nowMs'
      })
    } else if (role === 'review') {
      output = JSON.stringify({
        findings: [
          { severity: 'P0', symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' },
          { severity: 'P0', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'fs.existsSync(lockPath)' }
        ],
        verdict: 'CHANGES_REQUIRED'
      })
    } else if (role === 'research') {
      output = JSON.stringify({
        citations: [
          { anchorId: 'NOTE-A1', value: '15 minutes' },
          { anchorId: 'NOTE-B2', value: '0600 permissions' }
        ],
        unanswered: ['GPU VRAM requirement']
      })
    } else if (prompt.includes('Return JSON with module and invariant')) {
      output = JSON.stringify({ module: 'decision-kernel', invariant: 'P1 trusted priority' })
    } else {
      output = JSON.stringify({
        planTitle: 'Add safe dry-run flag to CLI config migration',
        steps: [
          { id: 's1', owner: 'architect', goal: 'Define dry-run contract & 0600 backup layout', verifyCmd: 'node --test tests/cli-migration.test.mjs' },
          { id: 's2', owner: 'implement', goal: 'Implement --dry-run diff preview and atomic 0600 backup write', verifyCmd: 'node --test tests/cli-migration.test.mjs' },
          { id: 's3', owner: 'review', goal: 'Audit symlink refusal and rollback restoration', verifyCmd: 'node --test tests/cli-migration.test.mjs' }
        ],
        rollback: 'Restore previous config atomically from 0600 backup snapshot',
        risks: ['Symlink target overwrite if lstatSync is omitted', 'Partial write corruption if non-atomic rename is used']
      })
    }
    return { ok: true, exitCode: 0, elapsedMs: 120, output, provenance }
  }

  const res = await runWarmstartFleet({
    mode: 'full',
    datasetPath: dsPath,
    catalogPath,
    experiencePath: expPath,
    playbookPath: pbPath,
    workerRunner: mockWorkerRunner
  })

  assert.equal(res.ok, true)
  assert.equal(res.modelsRun, 1)
  assert.equal(res.succeededModels, 1)
  const mRes = res.results[0]
  assert.equal(mRes.ok, true)
  assert.equal(mRes.externalDatasetCount, 1)
  assert.equal(mRes.taskResults.length, 6)
  assert.equal(mRes.seededExperienceCount, 6)
  assert.ok(mRes.card.overallScore >= 95, `expected high score, got ${mRes.card.overallScore}`)
  assert.equal(mRes.card.recommendedRoles.length, 5)

  // Verify FuguNano ledger received 6 Tier 2 warmstart_benchmark records
  const expEntries = loadRoutingExperience({ ledgerPath: expPath })
  assert.equal(expEntries.length, 6)
  assert.ok(expEntries.every((e) => e.evidenceTier === 'warmstart_benchmark'))

  // Verify human P1 trusted rule was NEVER modified or demoted!
  const pb = loadRoutingPlaybook({ playbookPath: pbPath })
  const humanRule = pb.rules.find((r) => r.id === 'rule_human_keep')
  assert.ok(humanRule)
  assert.equal(humanRule.status, 'trusted')
  assert.equal(humanRule.agentId, 'codex')

  // Verify model-catalog.json persisted the verified warmstart card WITHOUT mutating canonical `status`!
  const catAfter = loadModelCatalogWithStatus(catalogPath)
  assert.equal(catAfter.ok, true)
  assert.equal(catAfter.catalog.models['claude:claude-sonnet-4-6'].status, 'new_untested')
  assert.equal(catAfter.catalog.models['claude:claude-sonnet-4-6'].warmstart.card.benchmarkValid, true)
  assert.equal(catAfter.catalog.models['claude:claude-sonnet-4-6'].warmstart.scoringVersion, WARMSTART_SCORING_VERSION)
  assert.ok(catAfter.catalog.models['claude:claude-sonnet-4-6'].warmstart.suiteSha.length >= 8)

  // P2-7: Re-running with `force: true` and same suiteSha deduplicates Tier 2 experience records!
  const rerun = await runWarmstartFleet({
    mode: 'full',
    datasetPath: dsPath,
    force: true,
    catalogPath,
    experiencePath: expPath,
    playbookPath: pbPath,
    workerRunner: mockWorkerRunner
  })
  assert.equal(rerun.ok, true)
  assert.equal(rerun.results[0].seededExperienceCount, 0)
  assert.equal(rerun.results[0].skippedDuplicateExperienceCount, 6)
  assert.equal(loadRoutingExperience({ ledgerPath: expPath }).length, 6)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 sa-models CLI (calibrate + warmstart symlink refusal) & 1:1 RPC parity', () => {
  const tmp = makeTmpDir()
  const expPath = path.join(tmp, 'exp.jsonl')
  recordRoutingExperience(
    {
      evidenceTier: 'real_verified',
      repo: 'demo',
      role: 'implement',
      agentId: 'codex',
      vendor: 'openai',
      ok: true,
      verifierStatus: 'verified_pass',
      decisionScore: { engine: 'local-bandit', confidence: 0.9, chosenAgentId: 'codex' }
    },
    { ledgerPath: expPath }
  )

  const calOut = execFileSync(process.execPath, [SA_MODELS_BIN, 'calibrate', '--experience', expPath, '--json'], {
    encoding: 'utf8'
  })
  const calJson = JSON.parse(calOut)
  assert.equal(calJson.ok, true)
  assert.equal(calJson.sampleCount, 1)

  // Symlink external dataset must fail closed with non-zero exit
  const realFile = path.join(tmp, 'real.jsonl')
  const linkFile = path.join(tmp, 'link.jsonl')
  fs.writeFileSync(realFile, '{"id":"x","role":"debug","prompt":"hi","expectedTokens":["ok"]}\n', 'utf8')
  fs.symlinkSync(realFile, linkFile)
  let failedClosed = false
  try {
    execFileSync(
      process.execPath,
      [SA_MODELS_BIN, 'warmstart', '--catalog', path.join(tmp, 'cat.json'), '--dataset', linkFile, '--json'],
      { encoding: 'utf8', stdio: 'pipe' }
    )
  } catch (err) {
    failedClosed = true
    const out = String(err.stdout || '')
    assert.match(out, /symlink_refused/)
  }
  assert.equal(failedClosed, true)

  // Exact 1:1 RPC parity between rpc-registry.mjs and supervisorApi.ts
  const rpcSrc = fs.readFileSync(RPC_REGISTRY_PATH, 'utf8')
  const apiSrc = fs.readFileSync(SUPERVISOR_API_PATH, 'utf8')
  for (const method of ['supervisor.modelRadarWarmstart', 'supervisor.decisionCalibration']) {
    assert.ok(rpcSrc.includes(`'${method}'`), `rpc-registry.mjs must register ${method}`)
    assert.ok(apiSrc.includes(`'${method}'`), `supervisorApi.ts must expose ${method}`)
  }

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 Codex R1 regressions: P1 trusted > sticky, synthetic never auto-promotes, lifecycle/cache/calibration/async job guards', async () => {
  // P1-1: Human-trusted rule MUST beat healthy session-sticky lock in resolveUnifiedWorkerDispatch!
  const stickyRes = resolveUnifiedWorkerDispatch({
    spec: { agent: 'auto', role: 'implement', mode: 'build' },
    userText: '继续修改代码',
    roster: SAMPLE_ROSTER,
    livePolicy: {},
    learnedRec: { status: 'trusted', agentId: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
    stickySession: { hit: true, lock: { agentId: 'claude', model: 'claude-sonnet-4-6', effort: 'medium' } },
    learningMode: 'prefill'
  })
  assert.equal(stickyRes.agent.id, 'codex', 'P1 trusted rule must take precedence over session-sticky')
  assert.equal(stickyRes.authority, 'fugu-trusted')

  // P1-2: 5 synthetic warmstart passes MUST NOT auto-promote to `trusted` (stay `candidate`)
  const tmp = makeTmpDir('conductor-r1-')
  const synthExp = path.join(tmp, 'synth-exp.jsonl')
  const synthPb = path.join(tmp, 'synth-pb.json')
  for (let i = 0; i < 5; i += 1) {
    recordRoutingExperience(
      {
        evidenceTier: 'warmstart_benchmark',
        suiteId: `warmstart-v1:t${i}`,
        repo: 'model-warmstart',
        role: 'implement',
        agentId: 'claude',
        vendor: 'anthropic',
        model: 'claude-sonnet-4-6',
        ok: true,
        verifierStatus: 'verified_pass'
      },
      { ledgerPath: synthExp }
    )
  }
  const distilled = await distillRoutingPlaybookWithLocalQwen({
    ledgerPath: synthExp,
    playbookPath: synthPb,
    fetchImpl: null
  })
  const implRule = distilled.playbook.rules.find((r) => r.role === 'implement' && r.agentId === 'claude')
  assert.ok(implRule)
  assert.equal(implRule.status, 'candidate', 'synthetic warmstart passes must never auto-promote to trusted')

  // P1-3 & P2-6: Canonical lifecycle eligibility + fast->full fingerprint invalidation + rubric hash sensitivity
  const shaFast = computeWarmstartSuiteSha({ mode: 'fast', externalTasks: [] })
  const shaFull = computeWarmstartSuiteSha({ mode: 'full', externalTasks: [] })
  const shaExtA = computeWarmstartSuiteSha({
    mode: 'fast',
    externalTasks: [{ id: 'e1', role: 'debug', evaluator: 'external_jsonl_rubric', prompt: 'p', expectedTokens: ['A'] }]
  })
  const shaExtB = computeWarmstartSuiteSha({
    mode: 'fast',
    externalTasks: [{ id: 'e1', role: 'debug', evaluator: 'external_jsonl_rubric', prompt: 'p', expectedTokens: ['B'] }]
  })
  assert.notEqual(shaFast, shaFull, 'fast and full modes must have distinct fingerprints')
  assert.notEqual(shaExtA, shaExtB, 'different external rubric expectedTokens must change fingerprint')

  assert.equal(isModelEligibleForWarmstart({ status: 'skipped', dismissedAt: Date.now() }, { expectedFingerprint: shaFast }), false)
  assert.equal(isModelEligibleForWarmstart({ status: 'deprecated' }, { expectedFingerprint: shaFast }), false)
  assert.equal(isModelEligibleForWarmstart({ status: 'benchmarking' }, { expectedFingerprint: shaFast }), false)
  // Valid fast cache must NOT suppress a full run!
  const fastCachedModel = {
    status: 'new_untested',
    warmstart: { suiteVersion: WARMSTART_SUITE_VERSION, scoringVersion: WARMSTART_SCORING_VERSION, suiteSha: shaFast, benchmarkValid: true, card: { benchmarkValid: true } }
  }
  assert.equal(isModelEligibleForWarmstart(fastCachedModel, { expectedFingerprint: shaFast }), false)
  assert.equal(isModelEligibleForWarmstart(fastCachedModel, { expectedFingerprint: shaFull }), true)

  // P1-3 & P2-7: Mid-run concurrent dismissal aborts catalog persist, returns ok=false, and seeds 0 experience records!
  const raceCatPath = path.join(tmp, 'race-cat.json')
  const raceExpPath = path.join(tmp, 'race-exp.jsonl')
  const racePbPath = path.join(tmp, 'race-pb.json')
  saveModelCatalog(
    {
      schemaVersion: 1,
      models: {
        'codex:gpt-5.3-codex': {
          key: 'codex:gpt-5.3-codex',
          agentId: 'codex',
          modelId: 'gpt-5.3-codex',
          vendor: 'openai',
          status: 'new_untested',
          firstSeenAt: Date.now(),
          lastSeenAt: Date.now()
        },
        'claude:dismissed': {
          key: 'claude:dismissed',
          agentId: 'claude',
          modelId: 'dismissed',
          vendor: 'anthropic',
          status: 'skipped',
          dismissedAt: Date.now()
        }
      }
    },
    raceCatPath
  )
  const raceRes = await runWarmstartFleet({
    mode: 'fast',
    catalogPath: raceCatPath,
    experiencePath: raceExpPath,
    playbookPath: racePbPath,
    workerRunner: async ({ role, prompt }) => {
      // Simulate concurrent user dismissal while warmstart is executing!
      const cur = loadModelCatalogWithStatus(raceCatPath).catalog
      cur.models['codex:gpt-5.3-codex'].dismissedAt = Date.now()
      cur.models['codex:gpt-5.3-codex'].status = 'skipped'
      saveModelCatalog(cur, raceCatPath)
      return {
        ok: true,
        exitCode: 0,
        elapsedMs: 10,
        provenance: { agentId: 'codex', vendor: 'openai', requestedModel: 'gpt-5.3-codex', actualModel: 'gpt-5.3-codex', failover: false },
        output: prompt.includes('clampWindowPercent')
          ? '```js\nexport function clampWindowPercent(raw, { resetAtMs = null, nowMs = Date.now() } = {}) { if (resetAtMs !== null && Number.isFinite(Number(resetAtMs)) && Number(resetAtMs) <= Number(nowMs)) return 0; if (raw === null || raw === undefined || raw === "") return 0; const n = Number(raw); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0 }\n```'
          : role === 'review'
            ? JSON.stringify({
                findings: [
                  { severity: 'P0', symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' },
                  { severity: 'P0', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'fs.existsSync(lockPath)' }
                ],
                verdict: 'CHANGES_REQUIRED'
              })
            : JSON.stringify({
                planTitle: 'Safe dry-run migration',
                steps: [
                  { id: 's1', owner: 'architect', goal: 'Design backup', verifyCmd: 'npm test' },
                  { id: 's2', owner: 'implement', goal: 'Add dry-run', verifyCmd: 'npm test' },
                  { id: 's3', owner: 'review', goal: 'Audit perms', verifyCmd: 'npm test' }
                ],
                rollback: 'Restore 0600 backup',
                risks: ['Symlink attack', 'Partial write']
              })
      }
    }
  })
  assert.equal(raceRes.modelsRun, 1, 'dismissed model must not be selected')
  assert.equal(raceRes.ok, false, 'lifecycle change during execution must fail catalog persist loudly')
  assert.match(raceRes.error || '', /lifecycle_changed/)
  assert.equal(loadRoutingExperience({ ledgerPath: raceExpPath }).length, 0, 'failed catalog persist must not leave orphaned experience records')

  // P2-4: Fallback temperature scaling must recompute shouldAskConfirm consistently!
  const calConfirmRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72, calibrationTemperatures: { codex: 3.0 } },
    experiencePath: path.join(tmp, 'none-exp.jsonl'),
    playbookPath: path.join(tmp, 'none-pb.json'),
    decisionRunner: async () => ({
      engine: 'nemotron-local:test',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'medium', context: 'auto' },
      confidence: 0.8,
      lowConfidence: false,
      shouldAskConfirm: false
    })
  })
  assert.equal(calConfirmRes.decision.lowConfidence, true)
  assert.equal(calConfirmRes.decision.shouldAskConfirm, true, 'shouldAskConfirm must flip true when calibrated confidence drops below threshold')

  // P2-5: Evidence reranking must apply temperature scaling ONCE, never double-scaling budgetDecision.confidence!
  const rerankCalRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'high', riskLevel: 'medium' },
    roster: SAMPLE_ROSTER.filter((a) => a.id === 'codex' || a.id === 'claude'),
    entries: [],
    budgetUtility: { preset: 'balanced' },
    livePolicy: {
      decisionBackend: 'local-bandit',
      decisionConfidenceThreshold: 0.72,
      calibrationTemperatures: { codex: 2.5, claude: 2.0 }
    },
    experiencePath: path.join(tmp, 'none2-exp.jsonl'),
    playbookPath: path.join(tmp, 'none2-pb.json'),
    modelCatalog: {
      schemaVersion: 1,
      models: {
        'codex:gpt-5.3-codex': {
          key: 'codex:gpt-5.3-codex',
          agentId: 'codex',
          modelId: 'gpt-5.3-codex',
          vendor: 'openai',
          status: 'new_untested',
          warmstart: {
            suiteVersion: WARMSTART_SUITE_VERSION,
            scoringVersion: WARMSTART_SCORING_VERSION,
            suiteSha: shaFull,
            benchmarkValid: true,
            card: { benchmarkValid: true, overallScore: 35, roleScores: { implement: { score: 30, pass: false } }, recommendedRoles: [], avoidRoles: ['implement'] }
          }
        },
        'claude:claude-sonnet-4-6': {
          key: 'claude:claude-sonnet-4-6',
          agentId: 'claude',
          modelId: 'claude-sonnet-4-6',
          vendor: 'anthropic',
          status: 'new_untested',
          warmstart: {
            suiteVersion: WARMSTART_SUITE_VERSION,
            scoringVersion: WARMSTART_SCORING_VERSION,
            suiteSha: shaFull,
            benchmarkValid: true,
            card: { benchmarkValid: true, overallScore: 95, roleScores: { implement: { score: 95, pass: true } }, recommendedRoles: ['implement'], avoidRoles: [] }
          }
        }
      }
    }
  })
  assert.equal(rerankCalRes.decision.engine, 'unified-decision-kernel')
  const expectedOnce = Number(
    scaleConfidenceByTemperature(rerankCalRes.decision.rawConfidence, rerankCalRes.decision.calibrationTemperature).toFixed(4)
  )
  assert.equal(rerankCalRes.decision.confidence, expectedOnce, 'confidence must be temperature-scaled exactly once')

  // P2-9: runUnifiedSelfCalibration must exclude entries lacking genuine prediction-time confidence
  const noConfCal = runUnifiedSelfCalibration({
    entries: [
      { agentId: 'codex', verifierStatus: 'verified_pass', ok: true },
      { agentId: 'codex', verifierStatus: 'fail', ok: false }
    ]
  })
  assert.equal(noConfCal.sampleCount, 0)
  assert.equal(noConfCal.excludedWithoutConfidenceCount, 2)

  // P2-10: Async Warm-Start Job Controller prevents timeout, guards duplicates, and cancels cleanly!
  let releaseJob
  const jobCtrl = createWarmstartJobController({
    fleetRunner: async ({ signal }) => {
      await new Promise((resolve) => {
        releaseJob = resolve
        signal?.addEventListener('abort', resolve, { once: true })
      })
      return { ok: !signal?.aborted, aborted: Boolean(signal?.aborted) }
    }
  })
  const j1 = await jobCtrl.start({ mode: 'full', background: true })
  assert.equal(j1.ok, true)
  assert.equal(j1.accepted, true)
  assert.equal(j1.status, 'running')
  assert.ok(j1.jobId.startsWith('ws_'))

  const jDup = await jobCtrl.start({ mode: 'full', background: true })
  assert.equal(jDup.alreadyRunning, true)
  assert.equal(jDup.jobId, j1.jobId)

  const jCancel = jobCtrl.cancel(j1.jobId)
  assert.equal(jCancel.ok, true)
  assert.equal(jCancel.cancelled, true)
  await new Promise((r) => setTimeout(r, 15))
  const jStatus = jobCtrl.getStatus(j1.jobId)
  assert.equal(jStatus.ok, true)
  assert.equal(jStatus.job.status, 'cancelled')
  if (releaseJob) releaseJob()

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v12.7.0 Codex R2 regressions: real-only successPct + model-scoped Qwen, catalog lifecycle isolation, calibration confirm symmetry, FIFO nonblock, null-confidence guard & cancelling single-flight', async () => {
  const tmp = makeTmpDir('conductor-r2-')

  // R2 P1-2: 3 real passes + 1 real fail (75% real < 85%) + 3 synthetic warmstart passes (86% combined) MUST stay `candidate`!
  const mixExp = path.join(tmp, 'mix-exp.jsonl')
  const mixPb = path.join(tmp, 'mix-pb.json')
  for (let i = 0; i < 3; i += 1) {
    recordRoutingExperience(
      {
        evidenceTier: 'real_verified',
        repo: 'demo',
        role: 'implement',
        agentId: 'codex',
        vendor: 'openai',
        model: 'gpt-5.3-codex',
        ok: true,
        verifierStatus: 'verified_pass'
      },
      { ledgerPath: mixExp }
    )
    recordRoutingExperience(
      {
        evidenceTier: 'warmstart_benchmark',
        suiteId: `warmstart-v1:t${i}`,
        repo: 'model-warmstart',
        role: 'implement',
        agentId: 'codex',
        vendor: 'openai',
        model: 'gpt-5.3-codex',
        ok: true,
        verifierStatus: 'verified_pass'
      },
      { ledgerPath: mixExp }
    )
  }
  recordRoutingExperience(
    {
      evidenceTier: 'real_verified',
      repo: 'demo',
      role: 'implement',
      agentId: 'codex',
      vendor: 'openai',
      model: 'gpt-5.3-codex',
      ok: false,
      verifierStatus: 'fail'
    },
    { ledgerPath: mixExp }
  )
  const mixDistill = await distillRoutingPlaybookWithLocalQwen({
    ledgerPath: mixExp,
    playbookPath: mixPb,
    fetchImpl: null
  })
  const mixRule = mixDistill.playbook.rules.find((r) => r.role === 'implement' && r.agentId === 'codex')
  assert.ok(mixRule)
  assert.equal(mixRule.status, 'candidate', 'synthetic passes must not inflate real successPct past 85% gate')

  // R2 P1-2b: Qwen suggesting an unverified model MUST NOT inherit another model's real verified passes!
  const qwenExp = path.join(tmp, 'qwen-exp.jsonl')
  const qwenPb = path.join(tmp, 'qwen-pb.json')
  for (let i = 0; i < 4; i += 1) {
    recordRoutingExperience(
      {
        evidenceTier: 'real_verified',
        repo: 'demo',
        role: 'implement',
        agentId: 'codex',
        vendor: 'openai',
        model: 'gpt-5.3-codex',
        ok: true,
        verifierStatus: 'verified_pass'
      },
      { ledgerPath: qwenExp }
    )
  }
  const qwenDistill = await distillRoutingPlaybookWithLocalQwen({
    ledgerPath: qwenExp,
    playbookPath: qwenPb,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                insights: ['test'],
                recommendations: {
                  implement: { agentId: 'codex', model: 'unverified-brand-new-model', effort: 'high', reason: 'test' }
                }
              })
            }
          }
        ]
      })
    })
  })
  const unverifiedModelRule = qwenDistill.playbook.rules.find(
    (r) => r.role === 'implement' && r.agentId === 'codex' && r.model === 'unverified-brand-new-model'
  )
  assert.ok(unverifiedModelRule)
  assert.equal(unverifiedModelRule.status, 'candidate', 'unverified model must not inherit another model trusted status')

  // R2 P1-3: Dismissed & deprecated models in catalog MUST NOT affect live routing!
  const shaFull = computeWarmstartSuiteSha({ mode: 'full', externalTasks: [] })
  const dismissedCat = {
    schemaVersion: 1,
    models: {
      'codex:old-deprecated': {
        key: 'codex:old-deprecated',
        agentId: 'codex',
        modelId: 'old-deprecated',
        vendor: 'openai',
        status: 'deprecated',
        warmstart: {
          suiteVersion: WARMSTART_SUITE_VERSION,
          scoringVersion: WARMSTART_SCORING_VERSION,
          suiteSha: shaFull,
          benchmarkValid: true,
          card: { benchmarkValid: true, overallScore: 10, roleScores: { implement: { score: 10, pass: false } }, avoidRoles: ['implement'] }
        }
      },
      'claude:dismissed-model': {
        key: 'claude:dismissed-model',
        agentId: 'claude',
        modelId: 'dismissed-model',
        vendor: 'anthropic',
        status: 'skipped',
        dismissedAt: Date.now(),
        warmstart: {
          suiteVersion: WARMSTART_SUITE_VERSION,
          scoringVersion: WARMSTART_SCORING_VERSION,
          suiteSha: shaFull,
          benchmarkValid: true,
          card: { benchmarkValid: true, overallScore: 10, roleScores: { implement: { score: 10, pass: false } }, avoidRoles: ['implement'] }
        }
      }
    }
  }
  const snapDismissed = buildDecisionEvidenceSnapshot({
    role: 'implement',
    repo: 'demo',
    roster: SAMPLE_ROSTER,
    entries: [],
    modelCatalog: dismissedCat
  })
  assert.equal(Object.keys(snapDismissed.tier2Catalog.byAgent).length, 0, 'dismissed/deprecated models must be excluded from tier2Catalog')

  // R2 P2-4: Calibration relaxes low-conf-only shouldAskConfirm when T<1 raises confidence above threshold,
  // AND preserves explicit needsConfirmProb >= 0.65 even when reranking!
  const relaxRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72, calibrationTemperatures: { codex: 0.5 } },
    experiencePath: path.join(tmp, 'no1.jsonl'),
    playbookPath: path.join(tmp, 'no1.json'),
    decisionRunner: async () => ({
      engine: 'nemotron-local:test',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'medium', context: 'auto' },
      confidence: 0.65,
      lowConfidence: true,
      shouldAskConfirm: true
    })
  })
  assert.equal(relaxRes.decision.lowConfidence, false)
  assert.equal(relaxRes.decision.shouldAskConfirm, false, 'T<1 raising confidence above threshold must relax low-conf-only shouldAskConfirm')

  const keepExplicitRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72, calibrationTemperatures: { codex: 0.5 } },
    experiencePath: path.join(tmp, 'no2.jsonl'),
    playbookPath: path.join(tmp, 'no2.json'),
    decisionRunner: async () => ({
      engine: 'nemotron-local:test',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'medium', context: 'auto' },
      confidence: 0.9,
      lowConfidence: false,
      needsConfirmProb: 0.82,
      shouldAskConfirm: true
    })
  })
  assert.equal(keepExplicitRes.decision.shouldAskConfirm, true, 'explicit needsConfirmProb>=0.65 must be preserved after calibration')

  // R2 P2-8: Named FIFO pipe fails immediately without blocking via O_NONBLOCK!
  const fifoPath = path.join(tmp, 'blocking.fifo')
  execFileSync('mkfifo', [fifoPath])
  const t0 = Date.now()
  const fifoRes = loadExternalBenchmarkDataset(fifoPath)
  assert.ok(Date.now() - t0 < 1000, 'FIFO check must not block')
  assert.equal(fifoRes.ok, false)
  assert.equal(fifoRes.error, 'not_a_regular_file')

  // R2 P2-9: Explicit null confidence in recordRoutingExperience MUST stay null (never fabricated 0) and be excluded from calibration!
  const nullConfPath = path.join(tmp, 'null-conf.jsonl')
  recordRoutingExperience(
    {
      evidenceTier: 'real_verified',
      repo: 'demo',
      role: 'implement',
      agentId: 'codex',
      vendor: 'openai',
      ok: true,
      verifierStatus: 'verified_pass',
      decisionScore: { engine: 'local-bandit', confidence: null, chosenAgentId: 'codex' }
    },
    { ledgerPath: nullConfPath }
  )
  const nullEntries = loadRoutingExperience({ ledgerPath: nullConfPath })
  assert.equal(nullEntries.length, 1)
  assert.equal(nullEntries[0].decisionScore.confidence, null, 'null confidence must not serialize as 0')
  const nullCal = runUnifiedSelfCalibration({ entries: nullEntries })
  assert.equal(nullCal.sampleCount, 0)
  assert.equal(nullCal.excludedWithoutConfidenceCount, 1)

  // R2 P2-10: Cancelling job MUST keep single-flight lock until it actually settles!
  let settleUnresolved
  const slowCtrl = createWarmstartJobController({
    fleetRunner: async () => {
      await new Promise((resolve) => {
        settleUnresolved = resolve
      })
      return { ok: false, aborted: true }
    }
  })
  const slow1 = await slowCtrl.start({ mode: 'full', background: true })
  assert.equal(slow1.accepted, true)
  const cancelRes = slowCtrl.cancel(slow1.jobId)
  assert.equal(cancelRes.status, 'cancelling')
  const dupWhileCancelling = await slowCtrl.start({ mode: 'full', background: true })
  assert.equal(dupWhileCancelling.accepted, false, 'must NOT accept a second job while first job is still cancelling!')
  assert.equal(dupWhileCancelling.alreadyRunning, true)
  assert.equal(dupWhileCancelling.status, 'cancelling')
  assert.equal(dupWhileCancelling.jobId, slow1.jobId)
  settleUnresolved()
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(slowCtrl.getStatus(slow1.jobId).job.status, 'cancelled')

  // R3 P1-3: Deprecated catalog model with historical warmstart experience MUST NOT win live routing!
  const depHistoryRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'high', riskLevel: 'medium' },
    roster: [
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, model: 'current-model', roles: ['implement'] }
    ],
    entries: [
      {
        ts: Date.now(),
        evidenceTier: 'warmstart_benchmark',
        repo: 'demo',
        role: 'implement',
        agentId: 'codex',
        vendor: 'openai',
        model: 'old-deprecated-model',
        ok: true,
        verifierStatus: 'verified_pass'
      }
    ],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: path.join(tmp, 'no3.jsonl'),
    playbookPath: path.join(tmp, 'no3.json'),
    modelCatalog: {
      schemaVersion: 1,
      models: {
        'codex:old-deprecated-model': {
          key: 'codex:old-deprecated-model',
          agentId: 'codex',
          modelId: 'old-deprecated-model',
          vendor: 'openai',
          status: 'deprecated'
        }
      }
    }
  })
  assert.notEqual(
    depHistoryRes.decision?.chosen?.model,
    'old-deprecated-model',
    'deprecated catalog model must not win live routing via historical warmstart experience'
  )

  // R3 P2-9a: Null confidence from decisionRunner MUST stay null (never fabricated 0.72)!
  const nullRunnerRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72, calibrationTemperatures: { codex: 2.0 } },
    experiencePath: path.join(tmp, 'no4.jsonl'),
    playbookPath: path.join(tmp, 'no4.json'),
    decisionRunner: async () => ({
      engine: 'custom-test',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'medium', context: 'auto' },
      confidence: null,
      lowConfidence: false,
      shouldAskConfirm: false
    })
  })
  assert.equal(nullRunnerRes.decision.confidence, null, 'null confidence must not be fabricated to 0.72')
  assert.equal(nullRunnerRes.decision.rawConfidence, null)

  // R3 P2-9b: Approval round-trip preserves rawConfidence and final chosenAgentId (not stale probabilities[0])!
  const approvalRoundTrip = applyApprovedDispatchOverrides({
    bashActions: [{ command: 'sa-worker --agent claude --role implement --mode build "fix"', label: 'fix' }],
    approvalItems: [
      {
        index: 0,
        isWorker: true,
        role: 'implement',
        mode: 'build',
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        originalCommand: 'sa-worker --agent claude --role implement --mode build "fix"',
        routingAuthority: 'unified-decision-kernel',
        decision: {
          engine: 'unified-decision-kernel',
          confidence: 0.61,
          rawConfidence: 0.84,
          chosenAgentId: 'claude',
          probabilities: [
            { agentId: 'codex', probability: 0.75 },
            { agentId: 'claude', probability: 0.25 }
          ]
        }
      }
    ],
    overrideItems: [],
    roster: SAMPLE_ROSTER,
    policy: {},
    experiencePath: path.join(tmp, 'no5.jsonl'),
    playbookPath: path.join(tmp, 'no5.json')
  })
  assert.equal(approvalRoundTrip.approvedBashActions[0]._decisionScore.rawConfidence, 0.84)
  assert.equal(approvalRoundTrip.approvedBashActions[0]._decisionScore.chosenAgentId, 'claude')

  // R4 P1-3: Sticky route pinned to a deprecated catalog model MUST be invalidated & replaced!
  const stickyThread = {
    stickyRoutes: {
      implement: { agentId: 'codex', model: 'old-deprecated-model', effort: 'high', lockedAt: Date.now() }
    }
  }
  const [stickyBatchRes] = await evaluateBatchDispatchActions({
    bashActions: [{ command: 'sa-worker --agent auto --role implement --mode build "修代码"', label: '修代码' }],
    parsedSpecs: [{ agent: 'auto', role: 'implement', mode: 'build', effort: '', briefPreview: '修代码' }],
    userText: '修代码',
    repoKey: 'demo',
    worktreePath: tmp,
    roster: [
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, model: 'current-model', roles: ['implement'] }
    ],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    learningMode: 'prefill',
    expEntries: [],
    thread: stickyThread,
    experiencePath: path.join(tmp, 'no6.jsonl'),
    playbookPath: path.join(tmp, 'no6.json'),
    modelCatalog: {
      schemaVersion: 1,
      models: {
        'codex:old-deprecated-model': {
          key: 'codex:old-deprecated-model',
          agentId: 'codex',
          modelId: 'old-deprecated-model',
          vendor: 'openai',
          status: 'deprecated'
        }
      }
    },
    decisionRunner: runDecisionModel,
    extractTaskFeaturesFn: extractTaskFeatures,
    recommendForRoleFn: recommendForRole,
    resolveEffectiveModelLabelFn: (a, p) => ({ model: p?.model || a?.model || '' }),
    getActiveInfraCooldownsFn: () => ({})
  })
  assert.equal(stickyBatchRes.stickySession.hit, false, 'deprecated sticky model must invalidate stickySession')
  assert.notEqual(stickyBatchRes.unified.profile.model, 'old-deprecated-model')
  assert.notEqual(stickyThread.stickyRoutes?.implement?.model, 'old-deprecated-model')

  // R4 P2-9a: Local reranking with null decisionRunner confidence MUST keep confidence=null when budgetUtility is disabled!
  const rerankNullRes = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'high', riskLevel: 'medium' },
    roster: SAMPLE_ROSTER.filter((a) => a.id === 'codex' || a.id === 'claude'),
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: path.join(tmp, 'no7.jsonl'),
    playbookPath: path.join(tmp, 'no7.json'),
    modelCatalog: {
      schemaVersion: 1,
      models: {
        'codex:gpt-5.3-codex': {
          key: 'codex:gpt-5.3-codex',
          agentId: 'codex',
          modelId: 'gpt-5.3-codex',
          vendor: 'openai',
          status: 'new_untested',
          warmstart: {
            suiteVersion: WARMSTART_SUITE_VERSION,
            scoringVersion: WARMSTART_SCORING_VERSION,
            suiteSha: shaFull,
            benchmarkValid: true,
            card: { benchmarkValid: true, overallScore: 30, roleScores: { implement: { score: 30, pass: false } }, recommendedRoles: [], avoidRoles: ['implement'] }
          }
        },
        'claude:claude-sonnet-4-6': {
          key: 'claude:claude-sonnet-4-6',
          agentId: 'claude',
          modelId: 'claude-sonnet-4-6',
          vendor: 'anthropic',
          status: 'new_untested',
          warmstart: {
            suiteVersion: WARMSTART_SUITE_VERSION,
            scoringVersion: WARMSTART_SCORING_VERSION,
            suiteSha: shaFull,
            benchmarkValid: true,
            card: { benchmarkValid: true, overallScore: 95, roleScores: { implement: { score: 95, pass: true } }, recommendedRoles: ['implement'], avoidRoles: [] }
          }
        }
      }
    },
    decisionRunner: async () => ({
      engine: 'local-bandit',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'high', context: 'auto' },
      probabilities: [
        { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', probability: 0.6 },
        { agentId: 'claude', vendor: 'anthropic', model: 'claude-sonnet-4-6', probability: 0.4 }
      ],
      confidence: null,
      lowConfidence: false,
      shouldAskConfirm: false
    })
  })
  assert.equal(rerankNullRes.decision.engine, 'unified-decision-kernel')
  assert.equal(rerankNullRes.decision.confidence, null, 'rerank must not inherit budgetDecision confidence when budgetUtility is disabled')
  assert.equal(rerankNullRes.decision.rawConfidence, null)

  // R4 P2-9b: Calibration MUST exclude overridden / mismatched-agent predictions!
  const mismatchedCal = runUnifiedSelfCalibration({
    entries: [
      {
        agentId: 'claude',
        verifierStatus: 'fail',
        ok: false,
        userOverrode: true,
        decisionScore: { engine: 'local-bandit', confidence: 0.98, rawConfidence: 0.98, chosenAgentId: 'codex' }
      },
      {
        agentId: 'claude',
        verifierStatus: 'fail',
        ok: false,
        userOverrode: false,
        decisionScore: { engine: 'local-bandit', confidence: 0.95, rawConfidence: 0.95, chosenAgentId: 'codex' }
      }
    ]
  })
  assert.equal(mismatchedCal.sampleCount, 0)
  assert.equal(mismatchedCal.excludedMismatchedAgentCount, 2)

  // R5 P1-3: When an agent's OWN default `agent.model` is deprecated in catalog and no eligible alternative exists,
  // automated dispatch MUST fail closed (`unified.agent === null, blockedReason === 'catalog_model_ineligible'`)
  // instead of falling back to `agent.model` in CLI builders!
  const [allDeprecatedRes] = await evaluateBatchDispatchActions({
    bashActions: [{ command: 'sa-worker --agent auto --role implement --mode build "修代码"', label: '修代码' }],
    parsedSpecs: [{ agent: 'auto', role: 'implement', mode: 'build', effort: '', briefPreview: '修代码' }],
    userText: '修代码',
    repoKey: 'demo',
    worktreePath: tmp,
    roster: [
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, model: 'old', roles: ['implement'] }
    ],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    learningMode: 'prefill',
    expEntries: [],
    experiencePath: path.join(tmp, 'no8.jsonl'),
    playbookPath: path.join(tmp, 'no8.json'),
    modelCatalog: {
      schemaVersion: 1,
      models: {
        'codex:old': { key: 'codex:old', agentId: 'codex', modelId: 'old', vendor: 'openai', status: 'deprecated' }
      }
    },
    decisionRunner: runDecisionModel,
    extractTaskFeaturesFn: extractTaskFeatures,
    recommendForRoleFn: recommendForRole,
    resolveEffectiveModelLabelFn: (a, p) => ({ model: p?.model || a?.model || '' }),
    getActiveInfraCooldownsFn: () => ({})
  })
  assert.equal(allDeprecatedRes.unified.agent, null, 'must refuse automated dispatch when only agent default model is deprecated')
  assert.equal(allDeprecatedRes.unified.blockedReason, 'catalog_model_ineligible')
  assert.equal(allDeprecatedRes.decision?.chosen, null)

  // R6 P1-3 end-to-end: applySingleAuthorityBatchRewrites MUST neutralize the command fail-closed instead of leaving `--agent auto` intact!
  const blockedActions = [{ command: 'sa-worker --agent auto --role implement --mode build "修代码"', label: '修代码' }]
  applySingleAuthorityBatchRewrites({
    bashActions: blockedActions,
    parsedSpecs: [{ agent: 'auto', role: 'implement', mode: 'build', effort: '', briefPreview: '修代码' }],
    evalResults: [allDeprecatedRes],
    learningMode: 'prefill',
    thread: {},
    assistantMsg: {}
  })
  assert.equal(blockedActions[0]._blockedReason, 'catalog_model_ineligible')
  assert.doesNotMatch(blockedActions[0].command, /--agent auto/, 'blocked dispatch must never pass --agent auto to sa-worker')
  assert.match(blockedActions[0].command, /exit 1/)

  // R5 P2-10: Human-trusted route MUST NOT fabricate or floor rawConfidence when decisionRunner returns null or low confidence!
  const pbTrustedPath = path.join(tmp, 'pb-r5-trusted.json')
  saveRoutingPlaybook(
    {
      updatedAt: Date.now(),
      rules: [
        {
          id: 'rule_r5_trusted',
          scope: 'global',
          repo: '*',
          role: 'implement',
          agentId: 'codex',
          vendor: 'openai',
          model: 'gpt-5.3-codex',
          status: 'trusted',
          source: 'user-explicit',
          verifiedHits: 5,
          totalHits: 5
        }
      ]
    },
    { playbookPath: pbTrustedPath }
  )
  const trustedNullConf = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: path.join(tmp, 'no9.jsonl'),
    playbookPath: pbTrustedPath,
    decisionRunner: async () => ({
      engine: 'local-bandit',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'high', context: 'auto' },
      confidence: null,
      lowConfidence: false,
      shouldAskConfirm: false
    })
  })
  assert.equal(trustedNullConf.decision.chosen.agentId, 'codex')
  assert.equal(trustedNullConf.decision.rawConfidence, null, 'trusted route must keep null rawConfidence instead of fabricating 0.85')
  assert.equal(trustedNullConf.decision.confidence, null)

  const trustedLowConf = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: path.join(tmp, 'no10.jsonl'),
    playbookPath: pbTrustedPath,
    decisionRunner: async () => ({
      engine: 'local-bandit',
      chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-5.3-codex', effort: 'high', context: 'auto' },
      confidence: 0.51,
      lowConfidence: true,
      shouldAskConfirm: true
    })
  })
  assert.equal(trustedLowConf.decision.chosen.agentId, 'codex')
  assert.equal(trustedLowConf.decision.rawConfidence, 0.51, 'trusted route must keep genuine 0.51 prediction confidence without flooring to 0.82')
  assert.equal(trustedLowConf.decision.shouldAskConfirm, false, 'trusted route still executes without false-positive low-conf pause')

  // R6 P2: Trusted route where underlying decisionRunner predicted a DIFFERENT agent (`claude`) MUST set rawConfidence=null
  // so claude's prediction confidence is never misattributed to trusted `codex`!
  const trustedMismatchedPred = await decideDispatch({
    role: 'implement',
    repo: 'demo',
    features: { complexity: 'low', riskLevel: 'low' },
    roster: SAMPLE_ROSTER,
    entries: [],
    livePolicy: { decisionBackend: 'local-bandit', decisionConfidenceThreshold: 0.72 },
    experiencePath: path.join(tmp, 'no11.jsonl'),
    playbookPath: pbTrustedPath,
    decisionRunner: async () => ({
      engine: 'local-bandit',
      chosen: { agentId: 'dsh', vendor: 'deepseek', model: 'deepseek-reasoner', effort: 'high', context: 'auto', costTier: 'economy', unitCost: 1.5 },
      confidence: 0.93,
      lowConfidence: false,
      shouldAskConfirm: false
    })
  })
  const codexCost = getAgentCostProfile('codex')
  assert.equal(trustedMismatchedPred.decision.chosen.agentId, 'codex')
  assert.equal(trustedMismatchedPred.decision.rawConfidence, null, 'mismatched predicted agent confidence must not be attributed to trusted agent')
  assert.equal(trustedMismatchedPred.decision.confidence, null)
  assert.equal(trustedMismatchedPred.decision.chosen.costTier, codexCost.tier, 'trusted costTier must come from trusted agent, not predicted agent')
  assert.equal(trustedMismatchedPred.decision.chosen.unitCost, codexCost.unitCost)

  // R7 P1: Confirmed dispatch leaving an unresolved `catalog_model_ineligible` auto item MUST neutralize fail-closed!
  const confirmedBlocked = applyApprovedDispatchOverrides({
    bashActions: [{ command: 'sa-worker --agent auto --role implement --mode build "fix"', label: 'fix' }],
    approvalItems: [
      {
        index: 0,
        isWorker: true,
        role: 'implement',
        mode: 'build',
        agentId: 'auto',
        model: '',
        effort: 'auto',
        originalCommand: 'sa-worker --agent auto --role implement --mode build "fix"',
        routingAuthority: 'codexbar-fallback',
        blockedReason: 'catalog_model_ineligible'
      }
    ],
    overrideItems: [],
    roster: SAMPLE_ROSTER,
    policy: {},
    experiencePath: path.join(tmp, 'no12.jsonl'),
    playbookPath: path.join(tmp, 'no12.json')
  })
  assert.doesNotMatch(confirmedBlocked.approvedBashActions[0].command, /--agent auto/)
  assert.match(confirmedBlocked.approvedBashActions[0].command, /catalog_model_ineligible/)

  // R13 P2: Whitespace-padded dismissed modelKey MUST be rejected before any worker invocation!
  const wsPadCatPath = path.join(tmp, 'ws-pad-cat.json')
  saveModelCatalog(
    {
      schemaVersion: 1,
      models: {
        'claude:dismissed-pad': {
          key: 'claude:dismissed-pad',
          agentId: 'claude',
          modelId: 'dismissed-pad',
          vendor: 'anthropic',
          status: 'skipped',
          dismissedAt: Date.now()
        }
      }
    },
    wsPadCatPath
  )
  let wsPadWorkerCalls = 0
  const wsPadRes = await runWarmstartFleet({
    mode: 'fast',
    modelKey: '  claude:dismissed-pad  ',
    catalogPath: wsPadCatPath,
    experiencePath: null,
    playbookPath: null,
    workerRunner: async () => {
      wsPadWorkerCalls += 1
      return { ok: true, exitCode: 0, output: '' }
    }
  })
  assert.equal(wsPadRes.ok, false)
  assert.match(wsPadRes.error || '', /model_lifecycle_ineligible/)
  assert.equal(wsPadWorkerCalls, 0, 'whitespace-padded dismissed modelKey must never invoke workerRunner')

  // R14 P2: Internal whitespace around colon (`claude: dismissed-pad`) MUST canonicalize before lookup & assert 0 worker calls!
  const wsInternalPadRes = await runWarmstartFleet({
    mode: 'fast',
    modelKey: 'claude: dismissed-pad',
    catalogPath: wsPadCatPath,
    experiencePath: null,
    playbookPath: null,
    workerRunner: async () => {
      wsPadWorkerCalls += 1
      return { ok: true, exitCode: 0, output: '' }
    }
  })
  assert.equal(wsInternalPadRes.ok, false)
  assert.match(wsInternalPadRes.error || '', /model_lifecycle_ineligible/)
  assert.equal(wsPadWorkerCalls, 0, 'internal-whitespace dismissed modelKey must never invoke workerRunner')

  // R15 P2: Explicitly supplied whitespace-only modelKey MUST fail closed instead of falling through to fleet execution!
  const wsBlankRes = await runWarmstartFleet({
    mode: 'fast',
    modelKey: '   ',
    catalogPath: wsPadCatPath,
    experiencePath: null,
    playbookPath: null,
    workerRunner: async () => {
      wsPadWorkerCalls += 1
      return { ok: true, exitCode: 0, output: '' }
    }
  })
  assert.equal(wsBlankRes.ok, false)
  assert.match(wsBlankRes.error || '', /invalid_or_unknown_model_key:blank/)
  assert.equal(wsPadWorkerCalls, 0, 'explicit blank modelKey must never invoke workerRunner or fall through to fleet')

  // R16+R17 P2: Explicitly supplied non-string (`null`, `123`, `{}`, `['x']`) and whitespace-only values
  // for BOTH `modelKey` and `datasetPath` MUST fail closed in both runner & job controller with 0 worker calls!
  for (const badVal of [null, 123, {}, ['x']]) {
    const rBadModel = await runWarmstartFleet({
      mode: 'fast',
      modelKey: badVal,
      catalogPath: wsPadCatPath,
      experiencePath: null,
      playbookPath: null,
      workerRunner: async () => {
        wsPadWorkerCalls += 1
        return { ok: true, exitCode: 0, output: '' }
      }
    })
    assert.equal(rBadModel.ok, false)
    assert.match(rBadModel.error || '', /invalid_model_key:non_string/)
    const rBadDs = await runWarmstartFleet({
      mode: 'fast',
      datasetPath: badVal,
      catalogPath: wsPadCatPath,
      experiencePath: null,
      playbookPath: null,
      workerRunner: async () => {
        wsPadWorkerCalls += 1
        return { ok: true, exitCode: 0, output: '' }
      }
    })
    assert.equal(rBadDs.ok, false)
    assert.match(rBadDs.error || '', /invalid_dataset_path:non_string/)
    const jBadModel = await slowCtrl.start({ mode: 'fast', modelKey: badVal, background: true })
    assert.equal(jBadModel.ok, false)
    assert.match(jBadModel.error || '', /invalid_model_key:non_string/)
    const jBadDs = await slowCtrl.start({ mode: 'fast', datasetPath: badVal, background: true })
    assert.equal(jBadDs.ok, false)
    assert.match(jBadDs.error || '', /invalid_dataset_path:non_string/)
  }
  const rBlankDs = await runWarmstartFleet({
    mode: 'fast',
    datasetPath: '   ',
    catalogPath: wsPadCatPath,
    experiencePath: null,
    playbookPath: null,
    workerRunner: async () => {
      wsPadWorkerCalls += 1
      return { ok: true, exitCode: 0, output: '' }
    }
  })
  assert.equal(rBlankDs.ok, false)
  assert.match(rBlankDs.error || '', /invalid_or_unknown_dataset_path:blank/)
  assert.equal(wsPadWorkerCalls, 0, 'non-string/null/blank modelKey or datasetPath must never invoke workerRunner')

  fs.rmSync(tmp, { recursive: true, force: true })
})
