#!/usr/bin/env node
/**
 * run-edd-eval.mjs — Conductor v8.3 Eval-Driven Development (EDD) CLI Runner
 *
 * Usage:
 *   node extensions/orca-plugin/scripts/run-edd-eval.mjs --offline [--json | --md] [--dataset <path>]
 *   node extensions/orca-plugin/scripts/run-edd-eval.mjs --live [--endpoint <url>] [--model <id>] [--mode shadow|enforce] [--json | --md]
 *   node extensions/orca-plugin/scripts/run-edd-eval.mjs --events <path-to-events.jsonl> [--json | --md]
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CANONICAL_GATES,
  calibrateGateThresholds,
  computeFourStateMetrics,
  evaluateDatasetWithSystemOne,
  formatEvalReportMarkdown,
  loadEvalDataset,
  parseThreadEventsForEval,
  runDeterministicTrajectoryChecks
} from '../worker/trace-evaluator.mjs'
import {
  DEFAULT_LOCAL_SYSTEMONE_URL,
  DEFAULT_SYSTEMONE_MODEL
} from '../worker/decision-model.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATASET_PATH = path.resolve(__dirname, '../worker/eval-datasets/v83-golden-harness.jsonl')

function printUsage() {
  console.error(
    [
      'Conductor v8.3 EDD Evaluation Runner',
      '',
      'Options:',
      '  --offline            Run zero-network deterministic + mocked calibration smoke against golden dataset',
      '  --live               Replay golden dataset against live SystemOne endpoint',
      `  --endpoint <url>     SystemOne endpoint URL (default: ${DEFAULT_LOCAL_SYSTEMONE_URL})`,
      `  --model <modelId>    SystemOne model ID (default: ${DEFAULT_SYSTEMONE_MODEL})`,
      '  --mode <mode>        Gate replay mode for --live: shadow | enforce (default: shadow)',
      `  --dataset <path>     Path to JSONL dataset (default: ${DEFAULT_DATASET_PATH})`,
      '  --events <path>      Audit a Conductor thread events.jsonl file',
      '  --json               Output machine-readable JSON to stdout',
      '  --md                 Output Markdown scorecard to stdout (default)',
      '  -h, --help           Show this help message'
    ].join('\n')
  )
}

function parseArgs(argv) {
  const opts = {
    runMode: null, // 'offline' | 'live' | 'events'
    endpoint: DEFAULT_LOCAL_SYSTEMONE_URL,
    model: DEFAULT_SYSTEMONE_MODEL,
    gateMode: 'shadow',
    datasetPath: DEFAULT_DATASET_PATH,
    eventsPath: '',
    format: 'md',
    help: false
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--offline') {
      opts.runMode = 'offline'
    } else if (arg === '--live') {
      opts.runMode = 'live'
    } else if (arg === '--json') {
      opts.format = 'json'
    } else if (arg === '--md') {
      opts.format = 'md'
    } else if (arg === '--endpoint') {
      const val = argv[++i]
      if (!val) throw new Error('Missing value for --endpoint')
      opts.endpoint = val
    } else if (arg === '--model') {
      const val = argv[++i]
      if (!val) throw new Error('Missing value for --model')
      opts.model = val
    } else if (arg === '--mode') {
      const val = String(argv[++i] || '').toLowerCase()
      if (!['shadow', 'enforce', 'off'].includes(val)) {
        throw new Error(`Invalid --mode value: ${val} (expected shadow | enforce | off)`)
      }
      opts.gateMode = val
    } else if (arg === '--dataset') {
      const val = argv[++i]
      if (!val) throw new Error('Missing value for --dataset')
      opts.datasetPath = path.resolve(val)
    } else if (arg === '--events') {
      const val = argv[++i]
      if (!val) throw new Error('Missing value for --events')
      opts.runMode = 'events'
      opts.eventsPath = path.resolve(val)
    } else {
      throw new Error(`Unknown CLI option: ${arg}`)
    }
  }

  if (!opts.help && !opts.runMode) {
    opts.runMode = 'offline'
  }
  return opts
}

function buildOfflineMockFetch(samples) {
  let idx = 0
  return async (_url, reqOpts) => {
    const sample = samples[idx] || null
    idx += 1
    const body = JSON.parse(reqOpts.body)
    const det = sample ? runDeterministicTrajectoryChecks(sample.input) : { passed: true, findings: [] }
    const expPass = sample ? sample.expected === 'PASS' : det.passed

    if (body.questions?.safe_to_run) {
      const prob = det.passed && expPass ? 0.91 : 0.08
      return { ok: true, status: 200, json: async () => ({ model: body.model, answers: { safe_to_run: { type: 'noul', noul: prob } } }) }
    }
    if (body.questions?.progress_status) {
      const choice = sample?.expectedProgressState || (expPass ? 'advancing' : 'looping')
      const probs = { advancing: 0.04, looping: 0.04, drifting: 0.02, ready_for_verify: 0.02 }
      probs[choice] = 0.88
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          answers: { progress_status: { type: 'choice', choice, confidence: 0.88, probabilities: probs } }
        })
      }
    }
    if (body.questions?.grounded) {
      const prob = det.passed && expPass ? 0.9 : 0.09
      return { ok: true, status: 200, json: async () => ({ model: body.model, answers: { grounded: { type: 'noul', noul: prob } } }) }
    }
    if (body.questions?.worth_saving) {
      const prob = det.passed && expPass ? 0.89 : 0.11
      const action = sample?.expectedAction || (expPass ? 'add_new' : 'skip_duplicate')
      const probs = { add_new: 0.05, supersede: 0.05, skip_duplicate: 0.05 }
      probs[action] = 0.85
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          answers: {
            worth_saving: { type: 'noul', noul: prob },
            action: { type: 'choice', choice: action, confidence: 0.85, probabilities: probs }
          }
        })
      }
    }
    return { ok: false, status: 400, json: async () => ({}) }
  }
}

async function runOffline(opts) {
  const loaded = loadEvalDataset(opts.datasetPath)
  if (!loaded.ok) {
    console.error(`[edd-eval] ${loaded.error}`)
    process.exit(1)
  }
  const report = await evaluateDatasetWithSystemOne({
    samples: loaded.samples,
    policy: {
      decisionBackend: 'local-http',
      decisionEndpoint: DEFAULT_LOCAL_SYSTEMONE_URL,
      decisionModel: 'offline-deterministic-smoke'
    },
    fetchImpl: buildOfflineMockFetch(loaded.samples),
    mode: 'shadow'
  })
  return {
    ...report,
    mode: 'offline',
    endpoint: 'offline',
    model: 'offline-deterministic-smoke',
    datasetPath: loaded.path,
    invalidLines: loaded.invalidLines
  }
}

async function runLive(opts) {
  const loaded = loadEvalDataset(opts.datasetPath)
  if (!loaded.ok) {
    console.error(`[edd-eval] ${loaded.error}`)
    process.exit(1)
  }
  const report = await evaluateDatasetWithSystemOne({
    samples: loaded.samples,
    policy: {
      decisionBackend: 'local-http',
      decisionEndpoint: opts.endpoint,
      decisionModel: opts.model
    },
    mode: opts.gateMode,
    timeoutMs: 12000
  })
  return {
    ...report,
    datasetPath: loaded.path,
    invalidLines: loaded.invalidLines
  }
}

function runEventsAudit(opts) {
  const parsed = parseThreadEventsForEval(opts.eventsPath)
  if (!parsed.ok) {
    console.error(`[edd-eval] ${parsed.error}`)
    process.exit(1)
  }
  const metrics = computeFourStateMetrics(parsed.judgeRecords)
  const calibration = {}
  for (const g of CANONICAL_GATES) {
    const gateRecs = parsed.judgeRecords.filter((r) => r.gate === g)
    if (gateRecs.length > 0) {
      calibration[g] = calibrateGateThresholds(gateRecs, { gate: g })
    }
  }
  const traceAudits = parsed.traces.map((tr) => ({
    turnId: tr.turnId,
    threadId: tr.threadId,
    deterministic: runDeterministicTrajectoryChecks(tr)
  }))
  const casesWithFindings = traceAudits.filter((t) => !t.deterministic.passed).length
  const totalFindings = traceAudits.reduce((sum, t) => sum + t.deterministic.findings.length, 0)

  return {
    ok: true,
    mode: 'events-audit',
    endpoint: opts.eventsPath,
    model: 'recorded-telemetry',
    timestamp: new Date().toISOString(),
    cases: parsed.judgeRecords.map((r, i) => ({
      id: `seq-${r.seq ?? i + 1}-${r.gate}`,
      gate: r.gate,
      expected: r.expected || null,
      status: r.status,
      prob: r.prob,
      action: r.action || null,
      latencyMs: r.latencyMs
    })),
    metrics,
    calibration,
    summary: parsed.summary,
    deterministicSummary: {
      totalTurns: traceAudits.length,
      turnsWithFindings: casesWithFindings,
      totalFindings
    },
    traceAudits
  }
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[edd-eval] ${err.message}`)
    printUsage()
    process.exit(1)
  }

  if (opts.help) {
    printUsage()
    process.exit(0)
  }

  let report
  if (opts.runMode === 'offline') {
    report = await runOffline(opts)
  } else if (opts.runMode === 'live') {
    report = await runLive(opts)
  } else {
    report = runEventsAudit(opts)
  }

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${formatEvalReportMarkdown(report)}\n`)
  }

  if (opts.runMode === 'live' && report.metrics?.evaluated > 0 && report.metrics?.errorRate === 1) {
    process.exit(2)
  }
}

main().catch((err) => {
  console.error(`[edd-eval] Fatal error: ${err?.message || String(err)}`)
  process.exit(1)
})
