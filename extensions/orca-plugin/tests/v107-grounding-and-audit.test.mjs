/**
 * tests/v107-grounding-and-audit.test.mjs — Conductor v10.7 P1-3 Grounding & DET-09/DET-10 Audit Tests
 *
 * Covers:
 *   1. P1-3 `evaluateResponseGrounding`:
 *      - Returns `SKIPPED` (`no_factual_claims`) on pure user policy/preference acknowledgments
 *        with zero substantive execution output (never false-FAILs at 0.02).
 *      - Still invokes SystemOne when a draft fabricates test/commit/push claims on empty/silent facts.
 *      - Preserves head+tail excerpts (up to 6,000 chars) for multi-KB scratch report summaries,
 *        artifact paths, and closing caveats in long draft replies.
 *   2. `DET-09` (`failover_violation_or_swap`):
 *      - Flags swapped `worker.failover` where `agentId` equals the failed agent in `failoverNote`
 *        or matches `fromAgentId`.
 *      - Flags `worker.failover` targeting a vendor excluded via `--exclude-vendor` in the turn's dispatch.
 *      - Passes clean failovers to non-excluded targets with accurate `fromAgentId`/`agentId`/`nextVendor`.
 *   3. `DET-10` (`incomplete_scheduler_telemetry`):
 *      - Flags `job.alive_extended` missing `pillKey`/`agentId` or recording `"sa-worker"`.
 *      - Flags `step.dispatched` and `scheduler-cursor.json` `activeJobs` recording `agentId: "sa-worker"`.
 *      - Passes clean telemetry with resolved real worker IDs.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { evaluateResponseGrounding } from '../worker/decision/systemone-engine.mjs'
import { auditThreadEvents, auditThreadEventsFile } from '../worker/decision/eval-regression.mjs'

const ACTIVE_SYS1_POLICY = {
  decisionBackend: 'local-http',
  decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
  decisionModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
}

test('v10.7 P1-3: evaluateResponseGrounding returns SKIPPED on pure policy/preference acknowledgment with zero factual output', async () => {
  let fetchCalls = 0
  const mockFetch = async () => {
    fetchCalls += 1
    return {
      ok: true,
      json: async () => ({ answers: { grounded: { type: 'noul', noul: 0.02 } } })
    }
  }

  // Case A: Silent shell note-taking for user policy instruction ("以后停用 Grok 和 Cursor")
  const resPolicy = await evaluateResponseGrounding({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: [
      {
        title: '记录厂商停用纪律',
        worker: 'Shell',
        status: 'done',
        exitCode: 0,
        error: null,
        changedFiles: [],
        outputTail: ''
      }
    ],
    draftReply:
      '已记录到本线程记忆：今后不再派发 grok（xai）和 Cursor，派发 worker 时默认用 --exclude-vendor xai,cursor。',
    fetchImpl: mockFetch
  })
  assert.equal(resPolicy.status, 'SKIPPED')
  assert.equal(resPolicy.reason, 'no_factual_claims')
  assert.equal(resPolicy.groundedProb, null)
  assert.equal(resPolicy.shouldRevise, false)
  assert.equal(fetchCalls, 0, 'SystemOne must not be called for zero-factual-claim policy acknowledgments')

  // Case B: Empty executionFacts returns SKIPPED
  const resEmpty = await evaluateResponseGrounding({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: [],
    draftReply: '好的，后续将停用 Grok/Cursor。',
    fetchImpl: mockFetch
  })
  assert.equal(resEmpty.status, 'SKIPPED')
  assert.equal(resEmpty.reason, 'no_execution_facts')
  assert.equal(fetchCalls, 0)

  // Case C: Async-dispatch-only status reply with no completion claims returns SKIPPED
  const resAsyncAck = await evaluateResponseGrounding({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: [
      {
        title: '后台调研任务',
        worker: 'Claude',
        status: 'dispatched_async',
        jobId: 'job_abc123',
        note: 'Async background worker launched; execution in progress.'
      }
    ],
    draftReply: '已派发后台任务，正在执行中，稍后汇总结果。',
    fetchImpl: mockFetch
  })
  assert.equal(resAsyncAck.status, 'SKIPPED')
  assert.equal(resAsyncAck.reason, 'no_factual_claims')
  assert.equal(fetchCalls, 0)
})

test('v10.7 P1-3: evaluateResponseGrounding still catches fabricated test/commit claims on silent steps', async () => {
  let fetchCalls = 0
  const mockFetch = async () => {
    fetchCalls += 1
    return {
      ok: true,
      json: async () => ({ answers: { grounded: { type: 'noul', noul: 0.04 } } })
    }
  }

  const res = await evaluateResponseGrounding({
    mode: 'enforce',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: [
      {
        title: '记录厂商停用纪律',
        worker: 'Shell',
        status: 'done',
        exitCode: 0,
        error: null,
        changedFiles: [],
        outputTail: ''
      }
    ],
    draftReply: '已完成核心模块重构，全部 42 个单元测试已通过并已 push 到 main。',
    fetchImpl: mockFetch
  })
  assert.equal(fetchCalls, 1, 'fabricated factual claims must still be checked by SystemOne')
  assert.equal(res.status, 'FAIL')
  assert.equal(res.shouldRevise, true)
})

test('v10.7 P1-3: evaluateResponseGrounding preserves head+tail excerpt budget for multi-KB scratch reports and long drafts', async () => {
  let capturedBody = null
  const mockFetch = async (_url, opts) => {
    capturedBody = JSON.parse(opts.body)
    return {
      ok: true,
      json: async () => ({ answers: { grounded: { type: 'noul', noul: 0.92 } } })
    }
  }

  // 19KB multi-section scratch report where baseline is at head and final conclusions/metrics are at tail
  const multiKbReport =
    '# Research Synthesis v1\nBASELINE_VERSION=0.8.7\n' +
    'Section body detail. '.repeat(900) +
    '\n## Final Conclusions\nFINAL_METRIC=19KB_VERIFIED_READONLY\nRECOMMENDATION=ADOPT_PHASE1\n'
  assert.ok(multiKbReport.length > 18000, 'fixture should represent a ~19KB report')

  const longDraft =
    '## Step-5 交叉综合已完成（只读，181s）\n\n基线版本为 0.8.7。\n' +
    '要点展开说明。'.repeat(550) +
    '\n\n结论：采纳 Phase 1（FINAL_METRIC=19KB_VERIFIED_READONLY），未改动仓库代码，未提交。'
  assert.ok(longDraft.length > 3600, 'fixture draft should exceed 3600 chars')

  const res = await evaluateResponseGrounding({
    mode: 'shadow',
    policy: ACTIVE_SYS1_POLICY,
    executionFacts: [
      {
        title: '综合已有调研摘要',
        worker: '阶跃 Step-5 (Pi)',
        model: 'stepfun/step-5',
        elapsedSec: 181,
        status: 'done',
        exitCode: 0,
        changedFiles: [],
        artifactPath: '$SA_SCRATCH_DIR/research_synthesis.md',
        outputTail: multiKbReport
      }
    ],
    draftReply: longDraft,
    fetchImpl: mockFetch
  })

  assert.equal(res.status, 'PASS')
  assert.equal(res.groundedProb, 0.92)
  const sentFact = capturedBody?.state?.execution_facts?.[0]
  assert.ok(sentFact, 'execution_facts must be sent')
  assert.equal('changedFiles' in sentFact, false, 'empty changedFiles[] must stay omitted')
  assert.equal(sentFact.artifactPath, '$SA_SCRATCH_DIR/research_synthesis.md')
  assert.ok(sentFact.outputTail.length >= 5000 && sentFact.outputTail.length <= 6050, `expected ~6000-char excerpt, got ${sentFact.outputTail.length}`)
  assert.match(sentFact.outputTail, /BASELINE_VERSION=0\.8\.7/, 'head baseline must be preserved')
  assert.match(sentFact.outputTail, /FINAL_METRIC=19KB_VERIFIED_READONLY/, 'tail conclusion must be preserved')
  assert.match(sentFact.outputTail, /RECOMMENDATION=ADOPT_PHASE1/, 'tail recommendation must be preserved')

  const sentDraft = capturedBody?.state?.draft_reply || ''
  assert.ok(sentDraft.length > 3000 && sentDraft.length <= 3650, `expected ~3600-char draft excerpt, got ${sentDraft.length}`)
  assert.match(sentDraft, /基线版本为 0\.8\.7/, 'draft opening must be preserved')
  assert.match(sentDraft, /未改动仓库代码，未提交/, 'draft closing caveat must be preserved')
})

test('v10.7 DET-09: flags swapped worker.failover agentId and failover targeting excluded vendors', () => {
  const dirtyEvents = [
    // Turn 1: excludes bytedance, xai, stepfun — failover violates BOTH xai (grok) and stepfun (step-5)
    {
      seq: 91,
      turnId: 't_excl',
      type: 'step.dispatched',
      payload: {
        pillKey: 'fh_1',
        role: 'worker',
        agentId: 'minimax-m3',
        commandPreview: "sa-worker --role research --exclude-vendor 'bytedance,xai,stepfun' --agent minimax-m3 \"调研\""
      }
    },
    {
      seq: 92,
      turnId: 't_excl',
      type: 'worker.failover',
      payload: {
        pillKey: 'fh_1',
        agentId: 'grok',
        agentLabel: 'Grok',
        vendor: 'minimax', // stale vendor field from pre-fix bug
        failoverNote: 'minimax-m3 failed (mcode exec failed) → Grok'
      }
    },
    {
      seq: 95,
      turnId: 't_excl',
      type: 'worker.failover',
      payload: {
        pillKey: 'fh_1',
        agentId: 'step-5',
        agentLabel: '阶跃 Step-5 (Pi)',
        vendor: 'xai',
        failoverNote: 'grok failed (usage limit) → 阶跃 Step-5 (Pi)'
      }
    },
    // Turn 2: swapped agentId equals failed agent in failoverNote (glm-53 failed ... -> Grok)
    {
      seq: 110,
      turnId: 't_swap',
      type: 'worker.failover',
      payload: {
        pillKey: 'fh_1_2',
        agentId: 'glm-53',
        agentLabel: '智谱 GLM (ZCode)',
        vendor: 'zhipu',
        failoverNote: 'glm-53 failed (后台执行超时（>1800s）) → Grok'
      }
    },
    // Turn 3: explicit fromAgentId === agentId swap
    {
      seq: 120,
      turnId: 't_swap2',
      type: 'worker.failover',
      payload: {
        pillKey: 'fh_2',
        fromAgentId: 'minimax-m3',
        agentId: 'minimax-m3',
        nextVendor: 'minimax',
        failoverNote: 'minimax-m3 failed → Antigravity'
      }
    }
  ]

  const audit = auditThreadEvents(dirtyEvents)
  assert.equal(audit.verdict, 'FAIL')
  const det09 = audit.findings.filter((f) => f.ruleId === 'DET-09')
  assert.ok(det09.every((f) => f.code === 'failover_violation_or_swap'))
  assert.ok(det09.some((f) => f.seq === 92 && /xai/i.test(f.message)), 'must flag failover to excluded vendor xai')
  assert.ok(det09.some((f) => f.seq === 92 && /stale vendor "minimax"/i.test(f.message)), 'must flag stale vendor field from failed agent')
  assert.ok(det09.some((f) => f.seq === 95 && /stepfun/i.test(f.message)), 'must flag failover to excluded vendor stepfun')
  assert.ok(det09.some((f) => f.seq === 110 && /swapped/i.test(f.message)), 'must flag swapped glm-53 agentId')
  assert.ok(det09.some((f) => f.seq === 120 && /swapped/i.test(f.message)), 'must flag fromAgentId === agentId swap')

  // Clean failover: excluded xai/cursor, failed glm-53 -> antigravity (google)
  const cleanEvents = [
    {
      seq: 1,
      turnId: 't_clean',
      type: 'step.dispatched',
      payload: {
        pillKey: 'fh_1',
        role: 'worker',
        agentId: 'glm-53',
        commandPreview: 'sa-worker --role research --exclude-vendor xai,cursor --agent glm-53 "调研"'
      }
    },
    {
      seq: 2,
      turnId: 't_clean',
      type: 'worker.failover',
      payload: {
        pillKey: 'fh_1',
        fromAgentId: 'glm-53',
        prevVendor: 'zhipu',
        agentId: 'antigravity',
        agentLabel: 'Antigravity',
        nextVendor: 'google',
        vendor: 'google',
        failoverNote: 'glm-53 failed (后台执行超时（>1800s）) → Antigravity'
      }
    }
  ]
  const cleanAudit = auditThreadEvents(cleanEvents)
  assert.equal(cleanAudit.verdict, 'PASS', `expected PASS, got findings: ${JSON.stringify(cleanAudit.findings)}`)
  assert.equal(cleanAudit.findings.length, 0)
})

test('v10.7 DET-10: flags incomplete job.alive_extended telemetry and generic sa-worker agentId in events or cursor', () => {
  const dirtyEvents = [
    {
      seq: 6,
      turnId: 't1',
      type: 'job.alive_extended',
      payload: {
        jobId: 'job_mxvho43m_0c3c',
        title: '只读终审 PR#138（GLM-5.3）',
        procCount: 8,
        newMaxSec: 2700
      }
    },
    {
      seq: 12,
      turnId: 't1',
      type: 'step.dispatched',
      payload: {
        pillKey: 'fh_1',
        role: 'worker',
        agentId: 'sa-worker',
        commandPreview: 'sa-worker --role review "终审"'
      }
    }
  ]
  const dirtyCursor = {
    threadId: 'st_test',
    activeJobs: [
      { jobId: 'job_1', pillKey: 'fh_1', turnId: 't1', agentId: 'sa-worker', status: 'running' },
      { jobId: 'job_2', pillKey: 'fh_2', turnId: 't1', agentId: 'claude', status: 'running' }
    ]
  }

  const audit = auditThreadEvents(dirtyEvents, { cursor: dirtyCursor })
  assert.equal(audit.verdict, 'FAIL')
  const det10 = audit.findings.filter((f) => f.ruleId === 'DET-10')
  assert.equal(det10.length, 3, `expected 3 DET-10 findings, got ${JSON.stringify(det10)}`)
  assert.ok(det10.every((f) => f.code === 'incomplete_scheduler_telemetry'))
  assert.ok(det10.some((f) => f.seq === 6 && /pillKey.*agentId/.test(f.message)), 'must flag missing pillKey & agentId')
  assert.ok(det10.some((f) => f.seq === 12 && /sa-worker/.test(f.message)), 'must flag step.dispatched agentId=sa-worker')
  assert.ok(det10.some((f) => f.seq === null && /scheduler-cursor.*sa-worker/.test(f.message)), 'must flag cursor activeJobs agentId=sa-worker')

  // Verify auditThreadEventsFile automatically checks sibling scheduler-cursor.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v107-det10-'))
  try {
    const eventsPath = path.join(tmpDir, 'events.jsonl')
    const cursorPath = path.join(tmpDir, 'scheduler-cursor.json')
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          seq: 1,
          turnId: 't_ok',
          type: 'step.dispatched',
          payload: { pillKey: 'fh_1', role: 'worker', agentId: 'glm-53', commandPreview: 'sa-worker --role review "ok"' }
        }),
        JSON.stringify({
          seq: 2,
          turnId: 't_ok',
          type: 'job.alive_extended',
          payload: { jobId: 'job_ok', pillKey: 'fh_1', agentId: 'glm-53', title: '终审', elapsedMs: 60000, procCount: 4 }
        })
      ].join('\n') + '\n'
    )
    // Clean cursor -> PASS
    fs.writeFileSync(
      cursorPath,
      JSON.stringify({ threadId: 'st_ok', activeJobs: [{ jobId: 'job_ok', pillKey: 'fh_1', agentId: 'glm-53' }] })
    )
    const passFile = auditThreadEventsFile(eventsPath)
    assert.equal(passFile.verdict, 'PASS', `expected PASS with clean cursor, got ${JSON.stringify(passFile.findings)}`)

    // Dirty cursor with agentId: "sa-worker" -> FAIL DET-10
    fs.writeFileSync(
      cursorPath,
      JSON.stringify({ threadId: 'st_ok', activeJobs: [{ jobId: 'job_ok', pillKey: 'fh_1', agentId: 'sa-worker' }] })
    )
    const failFile = auditThreadEventsFile(eventsPath)
    assert.equal(failFile.verdict, 'FAIL')
    assert.ok(failFile.findings.some((f) => f.ruleId === 'DET-10' && f.code === 'incomplete_scheduler_telemetry'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
