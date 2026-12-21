import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import * as decisionIndex from '../worker/decision/index.mjs'
import * as detRules from '../worker/decision/det-rules.mjs'
import * as eddEvaluator from '../worker/decision/edd-evaluator.mjs'
import * as evalRegression from '../worker/decision/eval-regression.mjs'
import * as routerCalibration from '../worker/decision/router-calibration.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DECISION_DIR = path.resolve(__dirname, '../worker/decision')

const IMPORT_SPEC_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g

function countLines(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8')
  const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw
  return trimmed.length === 0 ? 0 : trimmed.split('\n').length
}

function listLocalImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8')
  const deps = []
  for (const m of src.matchAll(IMPORT_SPEC_RE)) {
    const spec = m[1]
    if (spec.startsWith('./') || spec.startsWith('../')) {
      deps.push(spec)
    }
  }
  return deps
}

describe('v12.2 Decision Domain Modular Decomposition', () => {
  it('enforces sa-entropy line-count caps on split eval-regression modules (<= 1450 hard cap)', () => {
    const evalLines = countLines(path.join(DECISION_DIR, 'eval-regression.mjs'))
    const detLines = countLines(path.join(DECISION_DIR, 'det-rules.mjs'))
    const eddLines = countLines(path.join(DECISION_DIR, 'edd-evaluator.mjs'))

    assert.ok(evalLines <= 1450, `eval-regression.mjs exceeds 1450 lines: ${evalLines}`)
    assert.ok(detLines <= 1450, `det-rules.mjs exceeds 1450 lines: ${detLines}`)
    assert.ok(eddLines <= 1450, `edd-evaluator.mjs exceeds 1450 lines: ${eddLines}`)

    // Tight v12.2 decomposition targets
    assert.ok(evalLines <= 1100, `eval-regression.mjs exceeds v12.2 target (1100): ${evalLines}`)
    assert.ok(detLines <= 1250, `det-rules.mjs exceeds v12.2 target (1250): ${detLines}`)
    assert.ok(eddLines <= 1250, `edd-evaluator.mjs exceeds v12.2 target (1250): ${eddLines}`)
  })

  it('preserves 100% referential identity (===) of exports across det-rules, edd-evaluator, eval-regression, and decision/index', () => {
    const detExports = [
      'evaluateDet13Signals',
      'runDeterministicTrajectoryChecks',
      'auditThreadEvents',
      'auditThreadEventsFile',
      'detectProbePairFromTurn'
    ]
    for (const name of detExports) {
      assert.equal(typeof detRules[name], 'function', `det-rules missing ${name}`)
      assert.strictEqual(evalRegression[name], detRules[name], `eval-regression.${name} !== det-rules.${name}`)
      assert.strictEqual(decisionIndex[name], detRules[name], `decision/index.${name} !== det-rules.${name}`)
    }

    const eddExports = [
      'CANONICAL_GATES',
      'VALID_VERDICTS',
      'DEFAULT_GOLDEN_DATASET_PATH',
      'normalizeGateName',
      'loadEvalDataset',
      'parseThreadEventsForEval',
      'computeFourStateMetrics',
      'calibrateGateThresholds',
      'evaluateDatasetWithSystemOne',
      'formatEvalReportMarkdown'
    ]
    for (const name of eddExports) {
      assert.notEqual(eddEvaluator[name], undefined, `edd-evaluator missing ${name}`)
      assert.strictEqual(evalRegression[name], eddEvaluator[name], `eval-regression.${name} !== edd-evaluator.${name}`)
      assert.strictEqual(decisionIndex[name], eddEvaluator[name], `decision/index.${name} !== edd-evaluator.${name}`)
    }

    const regressionOwnExports = [
      'DEFAULT_FEEDBACK_CASES_PATH',
      'captureFeedbackRegressionCase',
      'listFeedbackRegressionCases',
      'deleteFeedbackRegressionCase',
      'evaluateSingleRegressionCase',
      'runAbSnapshotRegression',
      'evaluateProbeContrast'
    ]
    for (const name of regressionOwnExports) {
      assert.notEqual(evalRegression[name], undefined, `eval-regression missing ${name}`)
      assert.strictEqual(decisionIndex[name], evalRegression[name], `decision/index.${name} !== eval-regression.${name}`)
    }

    // Router calibration proposal export also propagates cleanly through barrel
    assert.equal(typeof routerCalibration.buildCalibrationPolicyProposal, 'function')
    assert.strictEqual(decisionIndex.buildCalibrationPolicyProposal, routerCalibration.buildCalibrationPolicyProposal)

    // Sanity check direct evaluateDet13Signals behavior via re-export
    const det13 = decisionIndex.evaluateDet13Signals([
      { seq: 1, turnId: 't1', type: 'security.skill_blocked', payload: { bypassed: true } }
    ])
    assert.equal(det13.checkedSecurity, true)
    assert.equal(det13.findings.length, 1)
    assert.equal(det13.findings[0].ruleId, 'DET-13')
  })

  it('has zero circular imports and zero cross-domain imports inside worker/decision/', () => {
    const files = fs.readdirSync(DECISION_DIR).filter((f) => f.endsWith('.mjs')).sort()
    const graph = new Map()

    for (const file of files) {
      const fullPath = path.join(DECISION_DIR, file)
      const specs = listLocalImports(fullPath)
      const edges = []
      for (const spec of specs) {
        assert.ok(
          spec.startsWith('./') && !spec.includes('/..'),
          `Layer 0 violation: worker/decision/${file} imports non-sibling path "${spec}"`
        )
        const target = spec.slice(2)
        assert.ok(files.includes(target), `worker/decision/${file} imports missing sibling "${target}"`)
        edges.push(target)
      }
      graph.set(file, edges)
    }

    // det-rules.mjs and router-calibration.mjs should stay pure leaf modules
    assert.deepEqual(graph.get('det-rules.mjs'), [])
    assert.deepEqual(graph.get('router-calibration.mjs'), [])

    // DFS cycle detection across all files in worker/decision/
    const visiting = new Set()
    const visited = new Set()
    const cycles = []

    const dfs = (node, stack) => {
      if (visiting.has(node)) {
        const idx = stack.indexOf(node)
        cycles.push([...stack.slice(idx), node].join(' -> '))
        return
      }
      if (visited.has(node)) return
      visiting.add(node)
      stack.push(node)
      for (const next of graph.get(node) || []) {
        dfs(next, stack)
      }
      stack.pop()
      visiting.delete(node)
      visited.add(node)
    }

    for (const file of files) {
      dfs(file, [])
    }
    assert.deepEqual(cycles, [], `Circular imports detected in worker/decision/: ${cycles.join('; ')}`)
  })
})

describe('v12.2 Router Calibration Policy Proposal (buildCalibrationPolicyProposal)', () => {
  it('returns hasProposal=false with reason no_calibration_drift on empty or well-calibrated records', () => {
    const emptyRes = decisionIndex.buildCalibrationPolicyProposal([])
    assert.equal(emptyRes.hasProposal, false)
    assert.equal(emptyRes.reason, 'no_calibration_drift')
    assert.equal(emptyRes.calibration.sampleCount, 0)
    assert.equal(emptyRes.calibration.driftAlerts.length, 0)

    const cleanRecords = []
    for (let i = 0; i < 10; i += 1) {
      cleanRecords.push({
        agentId: 'claude',
        model: 'opus',
        effort: 'high',
        confidence: 0.8,
        verifiedPass: i < 8
      })
    }
    for (let i = 0; i < 10; i += 1) {
      cleanRecords.push({
        agentId: 'glm-53',
        model: 'glm-5.3',
        effort: 'medium',
        confidence: 0.6,
        ok: i < 6
      })
    }

    const cleanRes = decisionIndex.buildCalibrationPolicyProposal(cleanRecords, {
      numBins: 10,
      minArmSamples: 10,
      eceDriftThreshold: 0.08
    })
    assert.equal(cleanRes.hasProposal, false)
    assert.equal(cleanRes.reason, 'no_calibration_drift')
    assert.equal(cleanRes.calibration.sampleCount, 20)
    assert.equal(cleanRes.calibration.driftAlerts.length, 0)
    assert.equal(cleanRes.patch, undefined)
  })

  it('returns hasProposal=true, requiresUserConfirm=true, and bounded calibrationTemperatures patch on overconfident drifting arms', () => {
    const records = []
    // Drifting overconfident arm #1: confidence 0.92, actual pass rate 50% (10/20)
    for (let i = 0; i < 20; i += 1) {
      records.push({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        confidence: 0.92,
        ok: i < 10
      })
    }
    // Drifting overconfident arm #2: confidence 0.95, actual pass rate 40% (6/15)
    for (let i = 0; i < 15; i += 1) {
      records.push({
        agentId: 'step-5',
        model: 'step-5',
        effort: 'medium',
        confidence: 0.95,
        verifiedPass: i < 6
      })
    }
    // Well-calibrated arm: confidence 0.70, actual pass rate 70% (7/10) -> must NOT appear in patch
    for (let i = 0; i < 10; i += 1) {
      records.push({
        agentId: 'glm-53',
        confidence: 0.7,
        success: i < 7
      })
    }

    const proposal = decisionIndex.buildCalibrationPolicyProposal(records, {
      numBins: 10,
      minArmSamples: 10,
      eceDriftThreshold: 0.08
    })

    assert.equal(proposal.hasProposal, true)
    assert.equal(proposal.requiresUserConfirm, true)
    assert.equal(proposal.target, 'routing-policy.json')
    assert.equal(proposal.driftCount, 2)
    assert.ok(proposal.patch && typeof proposal.patch === 'object')
    assert.ok(proposal.patch.calibrationTemperatures && typeof proposal.patch.calibrationTemperatures === 'object')

    const temps = proposal.patch.calibrationTemperatures
    assert.deepEqual(Object.keys(temps).sort(), ['codex:gpt-5.4@high', 'step-5:step-5@medium'])
    assert.equal(Object.prototype.hasOwnProperty.call(temps, 'glm-53'), false)

    for (const [armKey, T] of Object.entries(temps)) {
      assert.equal(typeof T, 'number', `temperature for ${armKey} must be a number`)
      assert.ok(
        T >= routerCalibration.MIN_CALIBRATION_TEMPERATURE && T <= routerCalibration.MAX_CALIBRATION_TEMPERATURE,
        `temperature ${T} for ${armKey} out of bounds [${routerCalibration.MIN_CALIBRATION_TEMPERATURE}, ${routerCalibration.MAX_CALIBRATION_TEMPERATURE}]`
      )
      assert.ok(T > 1.0, `overconfident drifting arm ${armKey} should recommend T > 1.0, got ${T}`)
    }

    assert.equal(typeof proposal.summaryMarkdown, 'string')
    assert.match(proposal.summaryMarkdown, /routing-policy\.json/)
    assert.match(proposal.summaryMarkdown, /calibrationTemperatures/)
    assert.match(proposal.summaryMarkdown, /codex:gpt-5\.4@high/)
    assert.match(proposal.summaryMarkdown, /step-5:step-5@medium/)
    assert.equal(proposal.calibration.driftAlerts.length, 2)
  })
})
