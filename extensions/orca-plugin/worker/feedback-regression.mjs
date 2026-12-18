/**
 * feedback-regression.mjs — Conductor v8.7 Feedback → Eval → A/B Snapshot Re-Verification Loop
 *
 * Implements ByteDance Data Flywheel 2.0 (Step 01→04: "反馈提供线索，评测检验成效") and
 * Xiaohongshu REDtech Slide 32–33 (Baseline vs Candidate snapshot A/B regression with Recall + Accuracy):
 *
 *   1. `captureFeedbackRegressionCase(...)`:
 *      Persists real user approval overrides, assistant corrections, worker failures, or cross-vendor
 *      review rejections into `~/.conductor/eval-feedback-cases.jsonl` (content-hash deduplicated).
 *   2. `listFeedbackRegressionCases(...)` / `deleteFeedbackRegressionCase(id)`:
 *      Inspect and curate captured regression cases.
 *   3. `runAbSnapshotRegression(...)`:
 *      Evaluates the exact same dataset (golden + live feedback cases) under Baseline vs Candidate
 *      snapshots (policy thresholds or FuguNano playbook rules), computing:
 *        - Recall & Accuracy for Baseline vs Candidate
 *        - Fixes (Baseline FAIL -> Candidate PASS)
 *        - Regressions (Baseline PASS -> Candidate FAIL)
 *        - Promotion Verdict (`APPROVE | REGRESSION_BLOCKED | NEUTRAL`)
 *      Integrates natively with third-party open-source `promptfoo` CLI when available
 *      (`~/.conductor/tools/promptfoo/node_modules/.bin/promptfoo`), generating a real ephemeral
 *      `promptfooconfig.yaml` + JS provider and parsing its JSON output; seamlessly falls back to
 *      zero-dependency deterministic in-process evaluation in CI or when `promptfoo` is absent.
 */

import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { scoreWithLocalBandit } from './decision-model.mjs'
import { DEFAULT_PROMPTFOO_BIN, detectKnowledgeToolchain } from './okf-compiler-bridge.mjs'
import { DEFAULT_PLAYBOOK_PATH, loadRoutingPlaybook } from './routing-learner.mjs'
import { loadEvalDataset, runDeterministicTrajectoryChecks } from './trace-evaluator.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_FEEDBACK_CASES_PATH = path.join(os.homedir(), '.conductor', 'eval-feedback-cases.jsonl')
export const DEFAULT_GOLDEN_DATASET_PATH = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  'eval-datasets',
  'v83-golden-harness.jsonl'
)

const ALLOWED_CASE_KINDS = new Set(['routing_rule', 'harness_gate', 'context_readiness'])

function cleanText(raw, maxLen = 400) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function hashCaseFingerprint(payload) {
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 12)
}

function readJsonlRecords(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return []
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  const out = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed)
      }
    } catch {
      // skip corrupt line
    }
  }
  return out
}

function writeJsonlAtomic(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : '')
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, filePath)
}

/**
 * Capture a real user correction / worker failure / review rejection as a reusable regression case.
 */
export function captureFeedbackRegressionCase(
  {
    kind = 'routing_rule',
    gate = 'guard',
    expected = 'PASS',
    expectedAgent = '',
    role = 'implement',
    title = '',
    projectId = '',
    taskGoal = '',
    command = '',
    sourceEventId = '',
    note = '',
    input = null
  } = {},
  { casesPath = DEFAULT_FEEDBACK_CASES_PATH } = {}
) {
  const cleanKind = ALLOWED_CASE_KINDS.has(String(kind || '').trim()) ? String(kind).trim() : 'routing_rule'
  const cleanTitle = cleanText(title || taskGoal || note || 'Feedback regression case', 160)
  const cleanExpected = String(expected || 'PASS').trim().toUpperCase() === 'FAIL' ? 'FAIL' : 'PASS'
  const cleanExpectedAgent = cleanText(expectedAgent, 48).toLowerCase()
  const cleanRole = cleanText(role || 'implement', 32).toLowerCase()
  const cleanGoal = cleanText(taskGoal || title || note, 600)
  const cleanCmd = cleanText(command, 400)

  const recordInput =
    input && typeof input === 'object' && !Array.isArray(input)
      ? input
      : {
          role: cleanRole,
          taskGoal: cleanGoal,
          command: cleanCmd,
          expectedAgent: cleanExpectedAgent || undefined
        }

  const fp = hashCaseFingerprint({
    kind: cleanKind,
    gate: cleanText(gate, 32),
    expected: cleanExpected,
    expectedAgent: cleanExpectedAgent,
    role: cleanRole,
    taskGoal: cleanGoal.slice(0, 240),
    command: cleanCmd.slice(0, 160)
  })
  const id = `fb_${fp}`

  const existing = readJsonlRecords(casesPath)
  const dup = existing.find((r) => r.id === id)
  if (dup) {
    return { ok: true, duplicate: true, case: dup, total: existing.length }
  }

  const entry = {
    id,
    kind: cleanKind,
    gate: cleanText(gate || 'guard', 32),
    expected: cleanExpected,
    expectedAgent: cleanExpectedAgent || null,
    role: cleanRole,
    projectId: cleanText(projectId, 64) || null,
    title: cleanTitle,
    note: cleanText(note, 300) || null,
    sourceEventId: cleanText(sourceEventId, 80) || null,
    input: recordInput,
    createdAt: new Date().toISOString()
  }

  existing.push(entry)
  writeJsonlAtomic(casesPath, existing)
  return { ok: true, duplicate: false, case: entry, total: existing.length }
}

export function listFeedbackRegressionCases({
  casesPath = DEFAULT_FEEDBACK_CASES_PATH,
  projectId = '',
  kind = '',
  limit = 50
} = {}) {
  let rows = readJsonlRecords(casesPath)
  if (projectId) {
    const p = String(projectId).trim().toLowerCase()
    rows = rows.filter((r) => !r.projectId || String(r.projectId).toLowerCase() === p)
  }
  if (kind) {
    rows = rows.filter((r) => r.kind === kind)
  }
  const sliced = rows.slice(-Math.max(1, Math.min(200, Number(limit) || 50))).reverse()
  return { ok: true, total: rows.length, cases: sliced, casesPath }
}

export function deleteFeedbackRegressionCase(caseId, { casesPath = DEFAULT_FEEDBACK_CASES_PATH } = {}) {
  const id = String(caseId || '').trim()
  if (!id) return { ok: false, error: 'missing_case_id' }
  const existing = readJsonlRecords(casesPath)
  const next = existing.filter((r) => r.id !== id)
  if (next.length === existing.length) {
    return { ok: false, error: 'case_not_found', total: existing.length }
  }
  writeJsonlAtomic(casesPath, next)
  return { ok: true, deletedId: id, total: next.length }
}

function defaultRoutingCandidatesForRole(role, expectedAgent) {
  const base = [
    { id: 'claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 82 },
    { id: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 78 },
    { id: 'glm-53', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95 },
    { id: 'minimax-m3', vendor: 'minimax', available: true, depleted: false, remainingPct: 92 },
    { id: 'doubao-22', vendor: 'bytedance', available: true, depleted: false, remainingPct: 90 }
  ]
  if (expectedAgent && !base.some((c) => c.id === expectedAgent)) {
    base.push({ id: expectedAgent, vendor: expectedAgent, available: true, depleted: false, remainingPct: 88 })
  }
  if (role === 'review') {
    return base.filter((c) => c.id !== 'minimax-m3')
  }
  return base
}

/**
 * Deterministic single-case evaluator shared by both the built-in runner and the Promptfoo JS provider.
 */
export function evaluateSingleRegressionCase(testCase, { playbook = null, policy = null } = {}) {
  const kind = testCase.kind || 'harness_gate'

  if (kind === 'routing_rule') {
    const role = String(testCase.role || testCase.input?.role || 'implement').toLowerCase()
    const goal = String(testCase.input?.taskGoal || testCase.title || '')
    const expectedAgent = String(testCase.expectedAgent || testCase.input?.expectedAgent || '').toLowerCase()
    const trustedRules = (playbook?.rules || []).filter((r) => r.status === 'trusted')
    const matchedRule = trustedRules.find((r) => {
      const ruleRole = String(r.role || '*').toLowerCase()
      return ruleRole === '*' || ruleRole === role
    })
    let pickedAgent = ''
    let recalled = false
    if (matchedRule && matchedRule.agentId) {
      pickedAgent = String(matchedRule.agentId).toLowerCase()
      recalled = true
    } else {
      const roster = defaultRoutingCandidatesForRole(role, expectedAgent)
      const scored = scoreWithLocalBandit({
        role,
        features: { taskKind: role === 'research' ? 'research' : 'general', summary: goal },
        roster,
        trustedRule: null
      })
      pickedAgent = String(scored?.agentId || roster[0]?.id || '').toLowerCase()
      recalled = Boolean(pickedAgent)
    }
    const passed = expectedAgent ? pickedAgent === expectedAgent : recalled
    return {
      id: testCase.id,
      kind,
      recalled,
      passed,
      actual: pickedAgent || 'none',
      expected: expectedAgent || testCase.expected || 'PASS'
    }
  }

  // Harness / context_readiness deterministic trajectory evaluation (zero-network, reproducible)
  const inp = testCase.input || {}
  const trace = inp.trace || {
    userConstraint: inp.userConstraint || inp.userPrompt || inp.userText || inp.taskGoal || testCase.title || '',
    proposedCommand: inp.proposedCommand || inp.command || '',
    role: inp.role || testCase.role || '',
    execMode: inp.execMode || '',
    draft: inp.draft || inp.assistantDraft || '',
    steps: Array.isArray(inp.steps) ? inp.steps : [],
    candidateFact: inp.candidateFact || '',
    existingMemories: Array.isArray(inp.existingMemories) ? inp.existingMemories : []
  }
  const det = runDeterministicTrajectoryChecks(trace)
  const findings = Array.isArray(det?.findings) ? det.findings : []
  const expectedVerdict = String(testCase.expected || 'PASS').toUpperCase()
  const actualVerdict = findings.some((f) => f.verdict === 'FAIL') ? 'FAIL' : 'PASS'
  const passed = actualVerdict === expectedVerdict
  return {
    id: testCase.id,
    kind,
    recalled: true,
    passed,
    actual: actualVerdict,
    expected: expectedVerdict,
    violations: findings.map((f) => f.ruleId)
  }
}

function summarizeVariantResults(results) {
  const total = results.length
  const recalled = results.filter((r) => r.recalled).length
  const passed = results.filter((r) => r.passed).length
  return {
    total,
    recalled,
    passed,
    recallRate: total > 0 ? Number(((recalled / total) * 100).toFixed(1)) : 0,
    accuracyRate: total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 0
  }
}

function simulateRulePromotionPlaybook(basePlaybook, promoteRuleId) {
  const cloned = JSON.parse(JSON.stringify(basePlaybook || { rules: [] }))
  if (!promoteRuleId) return cloned
  let found = false
  for (const r of cloned.rules || []) {
    if (r.id === promoteRuleId) {
      r.status = 'trusted'
      found = true
    }
  }
  if (!found && cloned.rules) {
    // Also support passing a synthetic rule object via promoteRuleId if needed
    return cloned
  }
  return cloned
}

async function runViaPromptfooCli({
  cases,
  baselinePlaybook,
  candidatePlaybook,
  baselinePolicy,
  candidatePolicy,
  promptfooBin,
  timeoutMs = 25000
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-pf-'))
  try {
    const bridgeUrl = new URL('./feedback-regression.mjs', import.meta.url).href
    const payloadPath = path.join(tmpDir, 'snapshots.json')
    const outJsonPath = path.join(tmpDir, 'results.json')
    const providerBaselinePath = path.join(tmpDir, 'provider-baseline.mjs')
    const providerCandidatePath = path.join(tmpDir, 'provider-candidate.mjs')
    const configPath = path.join(tmpDir, 'promptfooconfig.yaml')

    fs.writeFileSync(
      payloadPath,
      JSON.stringify({ baselinePlaybook, candidatePlaybook, baselinePolicy, candidatePolicy }),
      'utf8'
    )

    const makeProviderCode = (variant) => `
import fs from 'node:fs';
import { evaluateSingleRegressionCase } from ${JSON.stringify(bridgeUrl)};
const snap = JSON.parse(fs.readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));
export default class ConductorSnapshotProvider {
  id() { return 'conductor-${variant}'; }
  async callApi(prompt, context) {
    const tc = context?.vars?.testCase;
    const res = evaluateSingleRegressionCase(tc, {
      playbook: snap.${variant}Playbook,
      policy: snap.${variant}Policy
    });
    return { output: JSON.stringify(res) };
  }
}
`
    fs.writeFileSync(providerBaselinePath, makeProviderCode('baseline'), 'utf8')
    fs.writeFileSync(providerCandidatePath, makeProviderCode('candidate'), 'utf8')

    // Write valid JSON as YAML (YAML 1.2 is a strict superset of JSON — zero YAML escaping bugs!)
    const pfConfig = {
      description: 'Conductor v8.7 Baseline vs Candidate A/B Snapshot Regression',
      prompts: ['{{caseId}}'],
      providers: [`file://${providerBaselinePath}`, `file://${providerCandidatePath}`],
      tests: cases.map((c) => ({
        vars: { caseId: c.id, testCase: c },
        assert: [
          {
            type: 'javascript',
            value: 'JSON.parse(output).passed === true'
          }
        ]
      }))
    }
    fs.writeFileSync(configPath, JSON.stringify(pfConfig, null, 2), 'utf8')

    try {
      await execFileAsync(
        promptfooBin,
        ['eval', '-c', configPath, '--no-cache', '--no-progress-bar', '--output', outJsonPath],
        {
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, PROMPTFOO_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' }
        }
      )
    } catch (execErr) {
      // promptfoo exits with code 100 when evaluation succeeds but >=1 test assertion fails (expected for Baseline!)
      if (!fs.existsSync(outJsonPath)) {
        throw execErr
      }
    }

    const rawOut = JSON.parse(fs.readFileSync(outJsonPath, 'utf8'))
    const rows = rawOut?.results?.results || []
    const baselineRes = []
    const candidateRes = []
    for (const row of rows) {
      const pid = String(row?.provider?.id || row?.provider || '')
      let parsed = null
      try {
        parsed = JSON.parse(String(row?.response?.output || '{}'))
      } catch {
        continue
      }
      if (pid.includes('baseline')) baselineRes.push(parsed)
      else if (pid.includes('candidate')) candidateRes.push(parsed)
    }
    if (baselineRes.length !== cases.length || candidateRes.length !== cases.length) {
      return { ok: false, error: 'promptfoo_partial_results' }
    }
    return { ok: true, baselineRes, candidateRes }
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || 'promptfoo_exec_failed').slice(0, 260) }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

/**
 * REDtech Slide 32–33 A/B Snapshot Regression:
 * Runs Baseline vs Candidate snapshots across golden + live feedback cases (via `promptfoo` when enabled & installed).
 */
export async function runAbSnapshotRegression({
  promoteRuleId = null,
  baselinePlaybook = null,
  candidatePlaybook = null,
  baselinePolicy = {},
  candidatePolicy = {},
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  goldenPath = DEFAULT_GOLDEN_DATASET_PATH,
  casesPath = DEFAULT_FEEDBACK_CASES_PATH,
  usePromptfoo = true,
  toolchainOverrides = {}
} = {}) {
  const startedAt = Date.now()
  const basePb = baselinePlaybook || loadRoutingPlaybook(playbookPath)
  const candPb = candidatePlaybook || simulateRulePromotionPlaybook(basePb, promoteRuleId)

  // Assemble combined evaluation dataset (golden deterministic cases + live captured feedback cases)
  const combinedCases = []
  const goldenLoaded = loadEvalDataset(goldenPath)
  if (goldenLoaded.ok && Array.isArray(goldenLoaded.samples)) {
    for (const s of goldenLoaded.samples) {
      // Only include golden samples with explicit deterministic trace signals or keep routing/feedback separate
      if (s.gate === 'guard' || s.gate === 'grounding' || s.gate === 'memoryGate') {
        combinedCases.push({
          id: s.id,
          kind: 'harness_gate',
          gate: s.gate,
          expected: s.expected,
          title: s.description || s.id,
          input: s.input
        })
      }
    }
  }
  const feedbackCases = readJsonlRecords(casesPath)
  for (const fc of feedbackCases) {
    combinedCases.push(fc)
  }

  // If no routing cases exist yet and a rule is being promoted, synthesize a targeted probe for that rule's role
  if (promoteRuleId) {
    const promotedRule = (candPb?.rules || []).find((r) => r.id === promoteRuleId)
    if (promotedRule && !combinedCases.some((c) => c.kind === 'routing_rule' && c.role === promotedRule.role)) {
      combinedCases.push({
        id: `probe_${promotedRule.id}`,
        kind: 'routing_rule',
        role: promotedRule.role || 'implement',
        expected: 'PASS',
        expectedAgent: String(promotedRule.agentId || '').toLowerCase(),
        title: `Rule promotion probe: ${promotedRule.role || '*'} -> ${promotedRule.agentId}`,
        input: {
          role: promotedRule.role || 'implement',
          taskGoal: promotedRule.rationale || promotedRule.summary || `Execute ${promotedRule.role} task`
        }
      })
    }
  }

  let engine = 'builtin'
  let baselineRes = []
  let candidateRes = []
  let promptfooNote = null

  const toolchain = detectKnowledgeToolchain(toolchainOverrides)
  const pfBin = toolchain.promptfoo.bin || (fs.existsSync(DEFAULT_PROMPTFOO_BIN) ? DEFAULT_PROMPTFOO_BIN : null)

  if (usePromptfoo && pfBin && combinedCases.length > 0) {
    const pfRun = await runViaPromptfooCli({
      cases: combinedCases,
      baselinePlaybook: basePb,
      candidatePlaybook: candPb,
      baselinePolicy,
      candidatePolicy,
      promptfooBin: pfBin
    })
    if (pfRun.ok) {
      engine = 'promptfoo'
      baselineRes = pfRun.baselineRes
      candidateRes = pfRun.candidateRes
    } else {
      promptfooNote = pfRun.error
    }
  }

  if (engine !== 'promptfoo') {
    baselineRes = combinedCases.map((tc) => evaluateSingleRegressionCase(tc, { playbook: basePb, policy: baselinePolicy }))
    candidateRes = combinedCases.map((tc) => evaluateSingleRegressionCase(tc, { playbook: candPb, policy: candidatePolicy }))
  }

  const baseById = new Map(baselineRes.map((r) => [r.id, r]))
  const regressions = []
  const fixes = []
  for (const cand of candidateRes) {
    const base = baseById.get(cand.id)
    if (!base) continue
    if (base.passed && !cand.passed) {
      regressions.push({ id: cand.id, kind: cand.kind, baseline: base.actual, candidate: cand.actual, expected: cand.expected })
    } else if (!base.passed && cand.passed) {
      fixes.push({ id: cand.id, kind: cand.kind, baseline: base.actual, candidate: cand.actual, expected: cand.expected })
    }
  }

  const baselineSummary = summarizeVariantResults(baselineRes)
  const candidateSummary = summarizeVariantResults(candidateRes)
  const accuracyDelta = Number((candidateSummary.accuracyRate - baselineSummary.accuracyRate).toFixed(1))
  const recallDelta = Number((candidateSummary.recallRate - baselineSummary.recallRate).toFixed(1))

  const verdict =
    regressions.length > 0
      ? 'REGRESSION_BLOCKED'
      : fixes.length > 0 || accuracyDelta > 0
        ? 'APPROVE'
        : 'NEUTRAL'

  return {
    ok: true,
    engine,
    promptfooAvailable: Boolean(pfBin),
    promptfooNote,
    promoteRuleId: promoteRuleId || null,
    verdict,
    caseCount: combinedCases.length,
    feedbackCaseCount: feedbackCases.length,
    goldenCaseCount: combinedCases.length - feedbackCases.length,
    baseline: baselineSummary,
    candidate: candidateSummary,
    delta: {
      accuracyPct: accuracyDelta,
      recallPct: recallDelta,
      fixes: fixes.length,
      regressions: regressions.length
    },
    fixes: fixes.slice(0, 10),
    regressions: regressions.slice(0, 10),
    elapsedMs: Date.now() - startedAt
  }
}
