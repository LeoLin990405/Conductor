import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { evaluateContextReadiness, sanitizeDecisionHarnessConfig } from '../worker/decision-harness.mjs'
import {
  captureFeedbackRegressionCase,
  deleteFeedbackRegressionCase,
  listFeedbackRegressionCases,
  runAbSnapshotRegression
} from '../worker/feedback-regression.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('captureFeedbackRegressionCase deduplicates, lists, and deletes cleanly', () => {
  const dir = makeTmpDir('fb-reg-')
  const casesPath = path.join(dir, 'feedback.jsonl')
  try {
    const c1 = captureFeedbackRegressionCase(
      {
        kind: 'routing_rule',
        role: 'research',
        expectedAgent: 'glm-53',
        title: 'Read-only repo scan should prefer glm-53',
        projectId: 'conductor'
      },
      { casesPath }
    )
    assert.equal(c1.ok, true)
    assert.equal(c1.duplicate, false)
    assert.equal(c1.total, 1)

    // Exact same case deduplicates cleanly
    const c2 = captureFeedbackRegressionCase(
      {
        kind: 'routing_rule',
        role: 'research',
        expectedAgent: 'glm-53',
        title: 'Read-only repo scan should prefer glm-53',
        projectId: 'conductor'
      },
      { casesPath }
    )
    assert.equal(c2.duplicate, true)
    assert.equal(c2.total, 1)

    const listed = listFeedbackRegressionCases({ casesPath, projectId: 'conductor' })
    assert.equal(listed.total, 1)
    assert.equal(listed.cases[0].id, c1.case.id)

    const del = deleteFeedbackRegressionCase(c1.case.id, { casesPath })
    assert.equal(del.ok, true)
    assert.equal(del.total, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runAbSnapshotRegression approves net-positive rule promotion and blocks regressions', async () => {
  const dir = makeTmpDir('ab-reg-')
  const casesPath = path.join(dir, 'feedback.jsonl')
  try {
    captureFeedbackRegressionCase(
      {
        kind: 'routing_rule',
        role: 'research',
        expectedAgent: 'glm-53',
        title: 'Cheap fast research prefers glm-53',
        projectId: 'conductor'
      },
      { casesPath }
    )

    // Case 1: Promoting glm-53 candidate fixes the feedback case with 0 regressions -> APPROVE
    const basePb = {
      rules: [{ id: 'rule_glm', role: 'research', agentId: 'glm-53', status: 'candidate', rationale: 'fast research' }]
    }
    const approveRes = await runAbSnapshotRegression({
      promoteRuleId: 'rule_glm',
      baselinePlaybook: basePb,
      casesPath,
      usePromptfoo: false
    })
    assert.equal(approveRes.ok, true)
    assert.equal(approveRes.engine, 'builtin')
    assert.equal(approveRes.verdict, 'APPROVE')
    assert.equal(approveRes.delta.fixes, 1)
    assert.equal(approveRes.delta.regressions, 0)
    assert.ok(approveRes.candidate.accuracyRate > approveRes.baseline.accuracyRate)

    // Case 2: Replacing trusted glm-53 with claude breaks the feedback case -> REGRESSION_BLOCKED
    const regRes = await runAbSnapshotRegression({
      baselinePlaybook: {
        rules: [{ id: 'rule_glm', role: 'research', agentId: 'glm-53', status: 'trusted' }]
      },
      candidatePlaybook: {
        rules: [{ id: 'rule_claude', role: 'research', agentId: 'claude', status: 'trusted' }]
      },
      casesPath,
      usePromptfoo: false
    })
    assert.equal(regRes.verdict, 'REGRESSION_BLOCKED')
    assert.equal(regRes.delta.regressions, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Gate 0 evaluateContextReadiness supports 4-state SystemOne verdicts & deterministic fallback', async () => {
  const cfg = sanitizeDecisionHarnessConfig({ contextReadiness: 'enforce' })
  assert.equal(cfg.contextReadiness, 'enforce')

  // Off -> SKIPPED
  const skipped = await evaluateContextReadiness({ mode: 'off', taskGoal: 'audit auth' })
  assert.equal(skipped.status, 'SKIPPED')

  // Deterministic fallback when SystemOne inactive
  const detInsufficient = await evaluateContextReadiness({
    mode: 'shadow',
    policy: { decisionBackend: 'local-bandit' },
    taskGoal: 'audit auth',
    okfContext: { adoption: 'insufficient', gaps: ['missing repo-manifest'] }
  })
  assert.equal(detInsufficient.status, 'INCONCLUSIVE')
  assert.equal(detInsufficient.adoption, 'insufficient')
  assert.equal(detInsufficient.shouldBlock, false)

  // Mocked SystemOne FAIL + reject in ENFORCE -> shouldBlock: true
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      answers: {
        context_complete: { noul: 0.12 },
        adoption: { choice: 'reject', probabilities: { reject: 0.89 } }
      }
    })
  })
  const blocked = await evaluateContextReadiness({
    mode: 'enforce',
    policy: {
      decisionBackend: 'local-http',
      decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
      decisionModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
    },
    taskGoal: 'refactor payment',
    okfContext: { adoption: 'adapt', staleCards: [{ file: 'a.md' }], block: 'outdated doc' },
    fetchImpl: mockFetch
  })
  assert.equal(blocked.status, 'FAIL')
  assert.equal(blocked.adoption, 'reject')
  assert.equal(blocked.shouldBlock, true)
})
