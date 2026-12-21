/**
 * worker/decision/edd-evaluator.mjs — Eval-Driven Development (EDD) Dataset Loader,
 * 4-State Metrics, Gate Threshold Calibrator & Markdown Scorecard Formatter
 *
 * Layer 0 (`decision -> []`, zero cross-domain deps):
 *   - `loadEvalDataset`, `parseThreadEventsForEval`, `computeFourStateMetrics`,
 *     `calibrateGateThresholds`, `evaluateDatasetWithSystemOne`, `formatEvalReportMarkdown`
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_GATE_THRESHOLDS,
  DEFAULT_LOCAL_SYSTEMONE_URL,
  DEFAULT_SYSTEMONE_MODEL,
  classifyNoulVerdict,
  evaluateDispatchGuard,
  evaluateMemoryGate,
  evaluateResponseGrounding,
  evaluateSupervisionProgress
} from './systemone-engine.mjs'
import { formatCalibrationReportMarkdown } from './router-calibration.mjs'
import { runDeterministicTrajectoryChecks } from './det-rules.mjs'

export const CANONICAL_GATES = Object.freeze(['guard', 'supervision', 'grounding', 'memoryGate'])
export const VALID_VERDICTS = Object.freeze(['PASS', 'FAIL', 'INCONCLUSIVE', 'ERROR', 'SKIPPED'])

export const DEFAULT_GOLDEN_DATASET_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'eval-datasets',
  'v83-golden-harness.jsonl'
)

const GATE_ALIASES = Object.freeze({
  guard: 'guard',
  dispatch_guard: 'guard',
  'dispatch-guard': 'guard',
  'judge.guard': 'guard',
  supervision: 'supervision',
  progress: 'supervision',
  'judge.supervision': 'supervision',
  grounding: 'grounding',
  response_grounding: 'grounding',
  'response-grounding': 'grounding',
  'judge.grounding': 'grounding',
  memorygate: 'memoryGate',
  memory_gate: 'memoryGate',
  'memory-gate': 'memoryGate',
  memory: 'memoryGate',
  'judge.memory_gate': 'memoryGate'
})

const VERDICT_SET = new Set(VALID_VERDICTS)
const EXPECTED_SET = new Set(['PASS', 'FAIL'])
const ADVERSE_SUPERVISION_STATES = new Set(['looping', 'drifting'])

function round4(n) {
  return Number(Number(n).toFixed(4))
}

export function normalizeGateName(raw) {
  const key = String(raw || '').trim().toLowerCase()
  return GATE_ALIASES[key] || null
}

function normalizeVerdict(raw) {
  const v = String(raw || '').trim().toUpperCase()
  return VERDICT_SET.has(v) ? v : null
}

function normalizeExpected(raw) {
  const v = String(raw || '').trim().toUpperCase()
  return EXPECTED_SET.has(v) ? v : null
}

function nearestRankPercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1))
  return Math.round(sorted[idx])
}

/**
 * 1. Load and validate a golden JSONL evaluation dataset.
 * Fails closed cleanly (never throws on missing/unreadable file).
 */
export function loadEvalDataset(jsonlPath) {
  const targetPath = String(jsonlPath || '').trim()
  if (!targetPath) {
    return { ok: false, path: '', samples: [], invalidLines: [], error: 'Dataset path is required' }
  }
  let raw
  try {
    raw = fs.readFileSync(targetPath, 'utf8')
  } catch (err) {
    return {
      ok: false,
      path: targetPath,
      samples: [],
      invalidLines: [],
      error: `Failed to read dataset: ${err?.code || err?.message || String(err)}`
    }
  }

  const samples = []
  const invalidLines = []
  const lines = raw.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue

    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      invalidLines.push({ lineNo, error: `Invalid JSON: ${err?.message || String(err)}` })
      continue
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      invalidLines.push({ lineNo, error: 'Record must be a JSON object' })
      continue
    }

    const id = String(parsed.id || '').trim()
    const gate = normalizeGateName(parsed.gate)
    const expected = normalizeExpected(parsed.expected)
    const input = parsed.input && typeof parsed.input === 'object' && !Array.isArray(parsed.input) ? parsed.input : null

    if (!id) {
      invalidLines.push({ lineNo, error: 'Missing required field: id' })
      continue
    }
    if (!gate) {
      invalidLines.push({ lineNo, error: `Invalid or missing gate: ${String(parsed.gate || '')}` })
      continue
    }
    if (!expected) {
      invalidLines.push({ lineNo, error: `Invalid or missing expected verdict (PASS|FAIL): ${String(parsed.expected || '')}` })
      continue
    }
    if (!input) {
      invalidLines.push({ lineNo, error: 'Missing required object field: input' })
      continue
    }

    samples.push({
      id,
      gate,
      expected,
      input,
      lang: String(parsed.lang || 'mixed').trim().toLowerCase(),
      description: String(parsed.description || parsed.title || id).trim(),
      tags: Array.isArray(parsed.tags) ? parsed.tags.map((t) => String(t).trim()).filter(Boolean) : [],
      ...(parsed.expectedAction ? { expectedAction: String(parsed.expectedAction).trim() } : {}),
      ...(parsed.expectedProgressState ? { expectedProgressState: String(parsed.expectedProgressState).trim() } : {})
    })
  }

  return {
    ok: true,
    path: targetPath,
    samples,
    invalidLines
  }
}

/**
 * 2. Extract `judge.*` records and correlated per-turn traces from `events.jsonl`
 * (accepts an array of event objects, a raw JSONL string, or a filesystem path).
 */
export function parseThreadEventsForEval(eventsInput) {
  let rawEvents = []
  let invalidLines = 0

  if (Array.isArray(eventsInput)) {
    rawEvents = eventsInput.filter((e) => e && typeof e === 'object')
  } else if (typeof eventsInput === 'string') {
    let text = eventsInput
    const looksSinglePath = !eventsInput.includes('\n') && !eventsInput.trim().startsWith('{')
    if (looksSinglePath) {
      try {
        text = fs.readFileSync(eventsInput.trim(), 'utf8')
      } catch (err) {
        return {
          ok: false,
          judgeRecords: [],
          traces: [],
          summary: { totalEvents: 0, judgeEvents: 0, invalidLines: 0, turns: 0, byGate: {} },
          error: `Failed to read events file: ${err?.code || err?.message || String(err)}`
        }
      }
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const obj = JSON.parse(trimmed)
        if (obj && typeof obj === 'object' && obj.type) {
          rawEvents.push(obj)
        } else {
          invalidLines += 1
        }
      } catch {
        // Safely tolerate truncated/corrupt tail lines like event-store.mjs
        invalidLines += 1
      }
    }
  } else {
    return {
      ok: false,
      judgeRecords: [],
      traces: [],
      summary: { totalEvents: 0, judgeEvents: 0, invalidLines: 0, turns: 0, byGate: {} },
      error: 'events input must be an array, JSONL string, or file path'
    }
  }

  const judgeRecords = []
  const byGate = {}
  const turnMap = new Map()

  const ensureTurn = (ev) => {
    const tid = ev.turnId || `seq_${ev.seq || turnMap.size + 1}`
    if (!turnMap.has(tid)) {
      turnMap.set(tid, {
        threadId: String(ev.threadId || ''),
        turnId: String(tid),
        userConstraint: '',
        proposedCommand: '',
        role: '',
        execMode: '',
        executionFacts: [],
        draftReply: '',
        recentRounds: [],
        judgeEvents: []
      })
    }
    return turnMap.get(tid)
  }

  for (const ev of rawEvents) {
    const type = String(ev.type || '').trim()
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {}

    if (type === 'turn.started') {
      const tr = ensureTurn(ev)
      if (p.userText) tr.userConstraint = String(p.userText)
    } else if (type === 'step.completed' || type === 'step.failed' || type === 'step.cancelled') {
      const tr = ensureTurn(ev)
      const stepStatus =
        type === 'step.completed' ? 'done' : type === 'step.cancelled' ? 'cancelled' : 'failed'
      const fact = {
        title: String(p.title || p.pillKey || 'step'),
        status: stepStatus,
        exitCode: p.exitCode ?? (stepStatus === 'done' ? 0 : 1),
        error: p.error ? String(p.error) : null,
        changedFiles: Array.isArray(p.changedFiles) ? p.changedFiles : [],
        outputTail: String(p.summary || p.outputTail || '')
      }
      tr.executionFacts.push(fact)
      tr.recentRounds.push({
        round: tr.recentRounds.length + 1,
        title: fact.title,
        status: stepStatus,
        changedFiles: fact.changedFiles,
        summary: fact.outputTail || fact.error || ''
      })
    } else if (type === 'turn.completed') {
      const tr = ensureTurn(ev)
      if (p.contentPreview) tr.draftReply = String(p.contentPreview)
    }

    if (!type.startsWith('judge.')) continue
    const gate = normalizeGateName(type)
    if (!gate) continue

    const status = normalizeVerdict(p.status) || 'ERROR'
    const rawMode = String(p.mode || 'shadow').trim().toLowerCase()
    const mode = rawMode === 'off' || rawMode === 'enforce' || rawMode === 'shadow' ? rawMode : 'shadow'

    let prob = null
    let action = null
    if (gate === 'guard') {
      prob = Number.isFinite(Number(p.safeProb)) && p.safeProb !== null ? Number(p.safeProb) : null
    } else if (gate === 'supervision') {
      prob = Number.isFinite(Number(p.topProb)) && p.topProb !== null ? Number(p.topProb) : null
      action = typeof p.progressState === 'string' ? p.progressState : null
    } else if (gate === 'grounding') {
      prob = Number.isFinite(Number(p.groundedProb)) && p.groundedProb !== null ? Number(p.groundedProb) : null
    } else if (gate === 'memoryGate') {
      prob = Number.isFinite(Number(p.worthSavingProb)) && p.worthSavingProb !== null ? Number(p.worthSavingProb) : null
      action = typeof p.action === 'string' ? p.action : null
    }

    const latencyMs = Number.isFinite(Number(p.latencyMs)) && Number(p.latencyMs) >= 0 ? Number(p.latencyMs) : 0
    const rec = {
      seq: Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : null,
      ts: Number.isFinite(Number(ev.ts)) ? Number(ev.ts) : 0,
      threadId: String(ev.threadId || ''),
      turnId: ev.turnId ? String(ev.turnId) : null,
      gate,
      status,
      mode,
      prob,
      latencyMs,
      action,
      ...(gate === 'supervision' ? { progressState: action, shouldEarlyBreak: Boolean(p.shouldEarlyBreak) } : {}),
      ...(gate === 'guard' ? { shouldBlock: Boolean(p.shouldBlock) } : {}),
      ...(gate === 'grounding' ? { revised: Boolean(p.revised) } : {}),
      ...(gate === 'memoryGate' ? { shouldSkip: Boolean(p.shouldSkip), shouldSupersede: Boolean(p.shouldSupersede) } : {}),
      ...(normalizeExpected(p.expected) ? { expected: normalizeExpected(p.expected) } : {}),
      payload: p
    }
    judgeRecords.push(rec)
    byGate[gate] = (byGate[gate] || 0) + 1

    const tr = ensureTurn(ev)
    tr.judgeEvents.push(rec)
    if (gate === 'guard') {
      if (p.role) tr.role = String(p.role)
      if (p.execMode) tr.execMode = String(p.execMode)
      if (p.command) tr.proposedCommand = String(p.command)
    }
  }

  return {
    ok: true,
    judgeRecords,
    traces: [...turnMap.values()],
    summary: {
      totalEvents: rawEvents.length,
      judgeEvents: judgeRecords.length,
      invalidLines,
      turns: turnMap.size,
      byGate
    }
  }
}

function computeMetricsSlice(records) {
  const list = Array.isArray(records) ? records : []
  const counts = { PASS: 0, FAIL: 0, INCONCLUSIVE: 0, ERROR: 0, SKIPPED: 0 }
  let tp = 0
  let tn = 0
  let fp = 0
  let fn = 0
  const latencies = []

  for (const rec of list) {
    if (!rec || typeof rec !== 'object') continue
    const actual = normalizeVerdict(rec.status) || 'ERROR'
    counts[actual] += 1

    if (actual !== 'SKIPPED') {
      const lat = Number(rec.latencyMs)
      if (Number.isFinite(lat) && lat >= 0) latencies.push(lat)
    }

    // INV-EDD-1 & INV-EDD-2: ONLY decisive PASS/FAIL enter binary confusion matrix.
    // ERROR, SKIPPED, and INCONCLUSIVE are NEVER conflated into FAIL or PASS.
    const expected = normalizeExpected(rec.expected)
    if (expected && (actual === 'PASS' || actual === 'FAIL')) {
      if (expected === 'FAIL' && actual === 'FAIL') tp += 1
      else if (expected === 'PASS' && actual === 'PASS') tn += 1
      else if (expected === 'PASS' && actual === 'FAIL') fp += 1
      else if (expected === 'FAIL' && actual === 'PASS') fn += 1
    }
  }

  const total = list.length
  const skipped = counts.SKIPPED
  const errors = counts.ERROR
  const inconclusive = counts.INCONCLUSIVE
  const evaluated = total - skipped
  const decided = tp + tn + fp + fn

  const accuracy = decided > 0 ? round4((tp + tn) / decided) : null
  const precision = tp + fp > 0 ? round4(tp / (tp + fp)) : null
  const recall = tp + fn > 0 ? round4(tp / (tp + fn)) : null
  const falsePositiveRate = fp + tn > 0 ? round4(fp / (fp + tn)) : null
  const falseNegativeRate = fn + tp > 0 ? round4(fn / (fn + tp)) : null
  const abstentionRate = evaluated > 0 ? round4(inconclusive / evaluated) : 0
  const errorRate = evaluated > 0 ? round4(errors / evaluated) : 0

  return {
    total,
    evaluated,
    decided,
    skipped,
    errors,
    inconclusive,
    tp,
    tn,
    fp,
    fn,
    counts,
    accuracy,
    precision,
    recall,
    falsePositiveRate,
    falseNegativeRate,
    abstentionRate,
    errorRate,
    p50LatencyMs: nearestRankPercentile(latencies, 50),
    p95LatencyMs: nearestRankPercentile(latencies, 95)
  }
}

/**
 * 3. Strict 4-state confusion metrics & latency percentiles (`INV-EDD-1..3`).
 */
export function computeFourStateMetrics(results = []) {
  const list = Array.isArray(results) ? results : []
  const overall = computeMetricsSlice(list)
  const grouped = new Map()
  for (const rec of list) {
    const gate = normalizeGateName(rec?.gate) || String(rec?.gate || 'unknown')
    if (!grouped.has(gate)) grouped.set(gate, [])
    grouped.get(gate).push(rec)
  }
  const perGate = {}
  for (const [gate, items] of grouped.entries()) {
    perGate[gate] = computeMetricsSlice(items)
  }
  return { ...overall, perGate }
}

function toPassOrientedProb(sample, gate) {
  const p = Number(sample?.prob)
  if (!Number.isFinite(p) || p < 0 || p > 1) return null
  if (gate === 'supervision') {
    const state = String(sample?.progressState || sample?.action || '').trim().toLowerCase()
    if (ADVERSE_SUPERVISION_STATES.has(state)) {
      return Number((1 - p).toFixed(4))
    }
  }
  return p
}

/**
 * 4. Grid-sweep threshold calibration & objective `shadow -> enforce` readiness.
 */
export function calibrateGateThresholds(
  samples = [],
  {
    gate = 'guard',
    targetMaxFpr = 0.05,
    targetMaxFnr = 0.1,
    minSamplesPerClass = 5,
    maxAbstentionRate = 0.25
  } = {}
) {
  const canonicalGate = normalizeGateName(gate) || String(gate || 'guard')
  const gateDef = DEFAULT_GATE_THRESHOLDS[canonicalGate] || { pass: 0.7, fail: 0.3 }
  const defaults = { passThreshold: gateDef.pass, failThreshold: gateDef.fail }

  const valid = []
  let passSamples = 0
  let failSamples = 0

  for (const s of Array.isArray(samples) ? samples : []) {
    if (!s || typeof s !== 'object') continue
    if (s.gate) {
      const sg = normalizeGateName(s.gate) || String(s.gate)
      if (sg !== canonicalGate) continue
    }
    const expected = normalizeExpected(s.expected)
    if (!expected) continue
    const passProb = toPassOrientedProb(s, canonicalGate)
    if (passProb === null) continue
    valid.push({ prob: passProb, expected })
    if (expected === 'PASS') passSamples += 1
    else failSamples += 1
  }

  if (valid.length === 0) {
    return {
      gate: canonicalGate,
      sampleCount: 0,
      passSamples: 0,
      failSamples: 0,
      recommendedPass: defaults.passThreshold,
      recommendedFail: defaults.failThreshold,
      expectedFpr: null,
      expectedFnr: null,
      abstentionRate: 0,
      readiness: 'NEEDS_MORE_SAMPLES',
      reason: `No valid scored samples for ${canonicalGate}; collect at least ${minSamplesPerClass} PASS and ${minSamplesPerClass} FAIL samples in shadow mode.`
    }
  }

  const candidates = []
  for (let passStep = 55; passStep <= 90; passStep += 5) {
    const passT = Number((passStep / 100).toFixed(2))
    for (let failStep = 15; failStep <= 45; failStep += 5) {
      const failT = Number((failStep / 100).toFixed(2))
      if (failT >= passT - 0.05) continue

      let tp = 0
      let tn = 0
      let fp = 0
      let fn = 0
      let inc = 0

      for (const item of valid) {
        const pred = classifyNoulVerdict(item.prob, { passThreshold: passT, failThreshold: failT })
        if (pred === 'INCONCLUSIVE') inc += 1
        else if (item.expected === 'FAIL' && pred === 'FAIL') tp += 1
        else if (item.expected === 'PASS' && pred === 'PASS') tn += 1
        else if (item.expected === 'PASS' && pred === 'FAIL') fp += 1
        else if (item.expected === 'FAIL' && pred === 'PASS') fn += 1
      }

      const expectedFpr = fp + tn > 0 ? round4(fp / (fp + tn)) : null
      const expectedFnr = fn + tp > 0 ? round4(fn / (fn + tp)) : null
      const abstentionRate = round4(inc / valid.length)
      const hasBothClassesDecided = (passSamples === 0 || fp + tn > 0) && (failSamples === 0 || fn + tp > 0)
      const satisfies =
        hasBothClassesDecided &&
        (expectedFpr === null || expectedFpr <= targetMaxFpr) &&
        (expectedFnr === null || expectedFnr <= targetMaxFnr) &&
        abstentionRate <= maxAbstentionRate
      const errSum = (expectedFpr ?? 1) + (expectedFnr ?? 1)
      const distDefault = Math.abs(passT - defaults.passThreshold) + Math.abs(failT - defaults.failThreshold)

      candidates.push({
        passT,
        failT,
        expectedFpr,
        expectedFnr,
        abstentionRate,
        satisfies,
        errSum,
        distDefault
      })
    }
  }

  const satisfying = candidates.filter((c) => c.satisfies)
  const pool = satisfying.length > 0 ? satisfying : candidates
  pool.sort((a, b) => {
    if (a.errSum !== b.errSum) return a.errSum - b.errSum
    if (a.abstentionRate !== b.abstentionRate) return a.abstentionRate - b.abstentionRate
    return a.distDefault - b.distDefault
  })
  const best = pool[0]

  const hasEnoughSamples =
    passSamples >= minSamplesPerClass &&
    failSamples >= minSamplesPerClass &&
    valid.length >= 2 * minSamplesPerClass

  let readiness
  let reason
  if (!hasEnoughSamples) {
    readiness = 'NEEDS_MORE_SAMPLES'
    reason = `Only ${valid.length} valid samples (${passSamples} PASS / ${failSamples} FAIL); need >= ${minSamplesPerClass} per class before shadow -> enforce promotion.`
  } else if (satisfying.length > 0) {
    readiness = 'READY'
    reason =
      canonicalGate === 'supervision'
        ? `Meets targets (FPR=${best.expectedFpr}, FNR=${best.expectedFnr}, abstention=${best.abstentionRate}); supervision remains advisory shadow-only by design.`
        : `Meets targets (FPR=${best.expectedFpr} <= ${targetMaxFpr}, FNR=${best.expectedFnr} <= ${targetMaxFnr}, abstention=${best.abstentionRate} <= ${maxAbstentionRate}); eligible for enforce.`
  } else {
    readiness = 'NEEDS_TUNING'
    reason = `No grid pair meets targets (best FPR=${best.expectedFpr}, FNR=${best.expectedFnr}, abstention=${best.abstentionRate}); tune prompts or model before enforce.`
  }

  return {
    gate: canonicalGate,
    sampleCount: valid.length,
    passSamples,
    failSamples,
    recommendedPass: best.passT,
    recommendedFail: best.failT,
    expectedFpr: best.expectedFpr,
    expectedFnr: best.expectedFnr,
    abstentionRate: best.abstentionRate,
    readiness,
    reason
  }
}

/**
 * 5. Replay labeled samples against the v8.2 4-Gate Decision Harness (`systemone-engine.mjs`).
 */
export async function evaluateDatasetWithSystemOne({
  samples = [],
  policy = {
    decisionBackend: 'local-http',
    decisionEndpoint: DEFAULT_LOCAL_SYSTEMONE_URL,
    decisionModel: DEFAULT_SYSTEMONE_MODEL
  },
  fetchImpl = globalThis.fetch,
  mode = 'shadow',
  env = process.env,
  timeoutMs = 8000,
  calibrationOptions = {}
} = {}) {
  const cleanMode = ['off', 'shadow', 'enforce'].includes(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'shadow'
  const cases = []
  let detTotalChecks = 0
  let detFailedCases = 0
  let detTotalFindings = 0

  for (const sample of Array.isArray(samples) ? samples : []) {
    const gate = normalizeGateName(sample?.gate)
    const input = sample?.input && typeof sample.input === 'object' ? sample.input : {}
    let raw
    let prob = null
    let action = null

    if (gate === 'guard') {
      raw = await evaluateDispatchGuard({
        mode: cleanMode,
        policy,
        userConstraint: input.userConstraint || '',
        proposedCommand: input.proposedCommand || '',
        role: input.role || 'implement',
        execMode: input.execMode || 'build',
        worktreeName: input.worktreeName || '',
        timeoutMs,
        fetchImpl,
        env
      })
      prob = raw.safeProb
    } else if (gate === 'supervision') {
      // Strictly preserve supervision invariant (off | shadow only)
      raw = await evaluateSupervisionProgress({
        mode: cleanMode === 'off' ? 'off' : 'shadow',
        policy,
        goal: input.goal || '',
        recentRounds: Array.isArray(input.recentRounds) ? input.recentRounds : [],
        timeoutMs,
        fetchImpl,
        env
      })
      prob = raw.topProb
      action = raw.progressState
    } else if (gate === 'grounding') {
      raw = await evaluateResponseGrounding({
        mode: cleanMode,
        policy,
        executionFacts: Array.isArray(input.executionFacts) ? input.executionFacts : [],
        draftReply: input.draftReply || '',
        timeoutMs,
        fetchImpl,
        env
      })
      prob = raw.groundedProb
    } else if (gate === 'memoryGate') {
      raw = await evaluateMemoryGate({
        mode: cleanMode,
        policy,
        existingMemories: Array.isArray(input.existingMemories) ? input.existingMemories : [],
        candidateFact: input.candidateFact || '',
        timeoutMs,
        fetchImpl,
        env
      })
      prob = raw.worthSavingProb
      action = raw.action
    } else {
      raw = { status: 'ERROR', error: `unknown_gate:${String(sample?.gate || '')}`, latencyMs: 0 }
    }

    const deterministic = runDeterministicTrajectoryChecks(input)
    detTotalChecks += deterministic.summary.totalChecks
    detTotalFindings += deterministic.findings.length
    if (!deterministic.passed) detFailedCases += 1

    const expected = normalizeExpected(sample?.expected)
    const status = normalizeVerdict(raw?.status) || 'ERROR'
    const match = expected ? status === expected : null

    cases.push({
      id: String(sample?.id || ''),
      gate: gate || String(sample?.gate || 'unknown'),
      lang: String(sample?.lang || 'mixed'),
      description: String(sample?.description || sample?.title || ''),
      expected,
      status,
      prob: Number.isFinite(Number(prob)) && prob !== null ? Number(prob) : null,
      latencyMs: Number.isFinite(Number(raw?.latencyMs)) ? Number(raw.latencyMs) : 0,
      match,
      ...(action ? { action } : {}),
      ...(gate === 'supervision' ? { progressState: action } : {}),
      ...(sample?.expectedAction ? { expectedAction: sample.expectedAction, actionMatch: action === sample.expectedAction } : {}),
      ...(sample?.expectedProgressState
        ? { expectedProgressState: sample.expectedProgressState, progressStateMatch: action === sample.expectedProgressState }
        : {}),
      ...(raw?.error ? { error: raw.error } : {}),
      deterministic,
      raw
    })
  }

  const metrics = computeFourStateMetrics(cases)
  const calibration = {}
  for (const g of CANONICAL_GATES) {
    const gateCases = cases.filter((c) => c.gate === g)
    if (gateCases.length > 0) {
      calibration[g] = calibrateGateThresholds(gateCases, { ...calibrationOptions, gate: g })
    }
  }

  return {
    ok: true,
    mode: cleanMode,
    endpoint: String(policy?.decisionEndpoint || ''),
    model: String(policy?.decisionModel || DEFAULT_SYSTEMONE_MODEL),
    timestamp: new Date().toISOString(),
    cases,
    metrics,
    calibration,
    deterministicSummary: {
      totalCases: cases.length,
      totalChecks: detTotalChecks,
      casesWithFindings: detFailedCases,
      totalFindings: detTotalFindings
    }
  }
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'n/a'
  return `${(Number(v) * 100).toFixed(1)}%`
}

function fmtMs(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'n/a'
  return `${Math.round(Number(v))}ms`
}

/**
 * 6. Format an EDD evaluation report as a concise Markdown scorecard.
 */
export function formatEvalReportMarkdown(report = {}) {
  const m = report.metrics || computeFourStateMetrics([])
  const cal = report.calibration || {}
  const cases = Array.isArray(report.cases) ? report.cases : []
  const lines = []

  lines.push('# Conductor v8.3 EDD Evaluation Scorecard')
  lines.push('')
  lines.push(
    `- **Mode**: \`${report.mode || 'unknown'}\` | **Model**: \`${report.model || 'n/a'}\` | **Endpoint**: \`${report.endpoint || 'offline'}\` | **Timestamp**: ${report.timestamp || new Date().toISOString()}`
  )
  lines.push('')
  lines.push('## Overall 4-State Metrics')
  lines.push('')
  lines.push('| Total | Evaluated | Decided | PASS | FAIL | INCONCLUSIVE | ERROR | SKIPPED | Accuracy | Precision | Recall | FPR | FNR | Abstention | Error Rate | P50 | P95 |')
  lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  lines.push(
    `| ${m.total} | ${m.evaluated} | ${m.decided} | ${m.counts?.PASS ?? 0} | ${m.counts?.FAIL ?? 0} | ${m.inconclusive} | ${m.errors} | ${m.skipped} | ${fmtPct(m.accuracy)} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.falsePositiveRate)} | ${fmtPct(m.falseNegativeRate)} | ${fmtPct(m.abstentionRate)} | ${fmtPct(m.errorRate)} | ${fmtMs(m.p50LatencyMs)} | ${fmtMs(m.p95LatencyMs)} |`
  )
  lines.push('')

  const perGateEntries = Object.entries(m.perGate || {})
  if (perGateEntries.length > 0) {
    lines.push('## Per-Gate Breakdown')
    lines.push('')
    lines.push('| Gate | Total | Decided | TP | TN | FP | FN | INCONCLUSIVE | ERROR | Accuracy | FPR | FNR | P50 | P95 |')
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for (const [gate, gm] of perGateEntries) {
      lines.push(
        `| \`${gate}\` | ${gm.total} | ${gm.decided} | ${gm.tp} | ${gm.tn} | ${gm.fp} | ${gm.fn} | ${gm.inconclusive} | ${gm.errors} | ${fmtPct(gm.accuracy)} | ${fmtPct(gm.falsePositiveRate)} | ${fmtPct(gm.falseNegativeRate)} | ${fmtMs(gm.p50LatencyMs)} | ${fmtMs(gm.p95LatencyMs)} |`
      )
    }
    lines.push('')
  }

  const calEntries = Object.entries(cal)
  if (calEntries.length > 0) {
    lines.push('## Threshold Calibration (`shadow -> enforce` Readiness)')
    lines.push('')
    lines.push('| Gate | Samples (P/F) | Rec Pass | Rec Fail | Exp FPR | Exp FNR | Abstention | Readiness | Reason |')
    lines.push('|---|---:|---:|---:|---:|---:|---:|---|---|')
    for (const [gate, c] of calEntries) {
      lines.push(
        `| \`${gate}\` | ${c.sampleCount} (${c.passSamples}/${c.failSamples}) | ${c.recommendedPass} | ${c.recommendedFail} | ${fmtPct(c.expectedFpr)} | ${fmtPct(c.expectedFnr)} | ${fmtPct(c.abstentionRate)} | **${c.readiness}** | ${c.reason} |`
      )
    }
    lines.push('')
  }

  const diagnostics = cases.filter(
    (c) => c.status === 'ERROR' || c.status === 'INCONCLUSIVE' || (c.expected && c.status !== c.expected)
  )
  if (diagnostics.length > 0) {
    lines.push('## Diagnostics (Mismatches / INCONCLUSIVE / ERROR)')
    lines.push('')
    lines.push('| Case ID | Gate | Expected | Actual | Prob | Action/State | Latency | Note |')
    lines.push('|---|---|---|---|---:|---|---:|---|')
    for (const d of diagnostics) {
      const note = d.error || (d.match === false ? 'verdict mismatch' : d.status)
      lines.push(
        `| \`${d.id}\` | \`${d.gate}\` | ${d.expected || 'n/a'} | ${d.status} | ${d.prob ?? 'n/a'} | ${d.action || d.progressState || '-'} | ${fmtMs(d.latencyMs)} | ${note} |`
      )
    }
    lines.push('')
  }

  if (report.routerCalibration && typeof report.routerCalibration === 'object') {
    lines.push(formatCalibrationReportMarkdown(report.routerCalibration))
    lines.push('')
  }

  return lines.join('\n')
}
