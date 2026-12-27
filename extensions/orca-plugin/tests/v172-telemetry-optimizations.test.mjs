import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { executeInProcessDispatcherOp } from '../worker/orchestrator/dispatcher-ops.mjs'
import { acquireFileLeases, createEmptyCraqStore } from '../worker/orchestrator/craq-context-store.mjs'
import { evaluateChunkBudget } from '../worker/orchestrator/chunk-budget-gate.mjs'
import { harvestCompletionBatch } from '../worker/orchestrator/sq-cq-loop.mjs'
import { evaluateResponseGrounding } from '../worker/decision/runtime-gates.mjs'

test('v17.2 read_artifact strips scratch/ and bare SA_SCRATCH_DIR/ prefixes safely', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v172-art-'))
  try {
    fs.writeFileSync(path.join(scratchDir, 'report.md'), 'hello artifact', 'utf8')
    for (const reqPath of ['report.md', 'scratch/report.md', './scratch/report.md', 'SA_SCRATCH_DIR/report.md', '$SA_SCRATCH_DIR/report.md']) {
      const res = await executeInProcessDispatcherOp(
        { action: 'board', op: 'read_artifact', path: reqPath },
        { scratchDir }
      )
      assert.equal(res.ok, true, `expected ok for ${reqPath}: ${res.error}`)
      assert.match(String(res.output || res.resultText || ''), /hello artifact/)
    }
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
})

test('v17.2 CRAQ acquireFileLeases ignores unexpanded env placeholders and /.local/ paths', () => {
  const store = createEmptyCraqStore({ mainHead: 'abc' })
  const res = acquireFileLeases(store, {
    chunkId: 'c1',
    jobId: 'j1',
    agentId: 'codex',
    files: ['SA_SCRATCH_DIR/card.md', '$SA_SCRATCH_DIR/other.md', '/.local/share/memfw/bin/sync.sh', 'src/real.mjs']
  })
  assert.equal(res.ok, true)
  assert.deepEqual(res.acquired, ['src/real.mjs'])
})

test('v17.2 chunk-budget-gate flags PR+CI polling bundles with COMBINED_PR_AND_CI_WAIT', () => {
  const res = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'C1硬门推送开PR并看门合并',
    brief: '推送分支开 PR 并看门合并，等待 CI 变绿后 squash'
  })
  assert.ok(res.violations.some((v) => v.code === 'COMBINED_PR_AND_CI_WAIT'))
})

test('v17.2 untracked standalone done workers do not trigger fake no_progress_circuit_breaker', () => {
  const backlog = {
    schemaVersion: 1,
    goalId: 'g1',
    objective: 'obj',
    status: 'active',
    metaEpoch: 1,
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    iteration: 1,
    maxIterations: 24,
    maxWallClockMs: 4 * 60 * 60 * 1000,
    quotaFloorPct: 15,
    oracles: [],
    chunks: [{ id: 'chunk-1', title: 'placeholder', role: 'implement', mode: 'build', status: 'pending' }]
  }
  // Run 4 standalone completions with no _chunkId -> streak must stay 0
  for (let i = 0; i < 4; i += 1) {
    const res = harvestCompletionBatch({
      backlog,
      completions: [{ status: 'done', jobId: `standalone_${i}` }],
      maxNoProgressRounds: 2,
      nowMs: 1_000_000 + (i + 1) * 1000
    })
    assert.notEqual(res.reason, 'no_progress_circuit_breaker')
  }
  assert.equal(backlog.noProgressStreak, 0)
})

test('v17.2 grounding trims 8-fact excerpt payloads well below legacy 32k chars', async () => {
  let capturedBody = ''
  const big = 'x'.repeat(10_000)
  const facts = Array.from({ length: 8 }, (_, i) => ({
    title: `fact-${i}`,
    status: 'done',
    exitCode: 0,
    outputTail: big
  }))
  const res = await evaluateResponseGrounding({
    mode: 'shadow',
    policy: { decisionBackend: 'local-http', decisionEndpoint: 'http://127.0.0.1:8095/v1/systemone' },
    executionFacts: facts,
    draftReply: 'All 8 checks passed with exit 0. ' + 'y'.repeat(6000),
    fetchImpl: async (_url, opts) => {
      capturedBody = String(opts?.body || '')
      return { ok: true, json: async () => ({ answers: { grounded: { noul: 0.92 } } }) }
    }
  })
  assert.equal(res.status, 'PASS')
  assert.ok(capturedBody.length < 22_000, `expected capped 8-fact payload < 22k chars (was > 32k), got ${capturedBody.length}`)
})
