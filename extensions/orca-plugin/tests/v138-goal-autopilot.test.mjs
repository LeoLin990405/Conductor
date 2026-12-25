/**
 * tests/v138-goal-autopilot.test.mjs
 *
 * Verifies Conductor v13.8.0:
 *   1. Goal-Driven Iterative Autopilot (`goal-autopilot.mjs`):
 *      - Persistent 0600 `goal-ledger.json` & `syncGoalLedgerFromPipeline`
 *      - Premature `reply` interception when milestones remain or unmerged/unreviewed build branches are reported
 *      - All 4 hard circuit breakers: user control/read-only/attention, in-flight jobs, no-progress stall &
 *        maxIterations/wallClock limits, human-only blocker & explicit `GOAL_VERIFIED_COMPLETE`
 *   2. Real Orca 1.4.322 Native Harness JSON schema fixes (`outcome.kind === 'structured'`, `receipt.requestId`)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  GOAL_VERIFIED_COMPLETE_TOKEN,
  detectIncompleteDeliveryReply,
  evaluateGoalStopGuard,
  formatGoalLedgerContextBlock,
  initOrUpdateGoalLedger,
  maybeContinueGoalOnReply,
  syncGoalLedgerFromPipeline,
  updateGoalMilestone
} from '../worker/orchestrator/index.mjs'
import {
  extractLaunchedChatSession,
  extractSendRequestId
} from '../worker/runtime/index.mjs'

test('v13.8: goalLedger persists 0600 snapshot, syncs from pipeline, and formats active context block', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v138-goal-'))
  try {
    const thread = { id: 'th_goal_1', title: 'Ship v13.8', messages: [] }
    const ledger = syncGoalLedgerFromPipeline(
      thread,
      {
        goal: '实现完整的自主滚动迭代闭环',
        waves: [
          { label: 'Wave 1: Core Engine', status: 'done' },
          { label: 'Wave 2: Cross-Vendor Review & Merge', status: 'pending' }
        ]
      },
      { scratchDir: tmpDir }
    )
    assert.ok(ledger)
    assert.equal(ledger.status, 'active')
    assert.equal(ledger.milestones.length, 2)
    assert.equal(ledger.milestones[0].status, 'done')
    assert.equal(ledger.milestones[1].status, 'pending')

    const diskPath = path.join(tmpDir, 'goal-ledger.json')
    assert.equal(fs.existsSync(diskPath), true)
    assert.equal(fs.statSync(diskPath).mode & 0o777, 0o600)

    const ctxBlock = formatGoalLedgerContextBlock(thread)
    assert.match(ctxBlock, /ACTIVE GOAL AUTOPILOT/)
    assert.match(ctxBlock, /1\/2 里程碑完成/)
    assert.match(ctxBlock, /Wave 2: Cross-Vendor Review & Merge/)
    assert.match(ctxBlock, /GOAL_VERIFIED_COMPLETE/)

    updateGoalMilestone(thread, 'W2', 'done', 'merged & green', { scratchDir: tmpDir })
    assert.equal(thread.goalLedger.milestones[1].status, 'done')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v13.8: evaluateGoalStopGuard & maybeContinueGoalOnReply intercept premature stops on remaining milestones and unmerged build branches', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v138-guard-'))
  try {
    // Case A: Real live-trace pattern (build branch unreviewed/unmerged, Brain tries to reply and stop)
    const thread = {
      id: 'th_live_pattern',
      title: 'Fix CI timing gate & 4k latency',
      autoContinueOnWakeup: true,
      messages: [
        { role: 'user', content: '修好计时门和 4k 延迟门并合并推送' },
        {
          role: 'assistant',
          delegations: [
            {
              role: 'worker',
              status: 'done',
              execMode: 'build',
              isolatedBranch: 'fix/timing-gate-curl-linear',
              mergedToMain: false
            }
          ]
        }
      ]
    }
    const draft = '## curl 线性计时门加固完成（Claude，1084s，exit 0，未 push/merge）\n下一步建议：安排跨厂复核后合入 main。'
    const det = detectIncompleteDeliveryReply(draft, thread)
    assert.equal(det.incomplete, true)
    assert.ok(det.reasons.some((r) => r.includes('unmerged_build_branch:fix/timing-gate-curl-linear')))

    const loopMessages = []
    const events = []
    const turnState = { goalContinuations: 0 }
    const assistantMsg = { id: 'm_1', intro: '' }
    const intercepted = maybeContinueGoalOnReply({
      finalContent: draft,
      step: 1,
      maxSteps: 10,
      thread,
      assistantMsg,
      worktreeInfo: { path: tmpDir, displayName: 'repo' },
      policy: { autonomousDelivery: true },
      turnState,
      loopMessages,
      updateMeter: (s) => `[step ${s}/10]`,
      recordThreadEvent: (_tid, ev) => events.push(ev),
      persistAndNotify: () => {},
      activeJobCount: 0,
      scratchDir: tmpDir
    })
    assert.equal(intercepted, true, 'must intercept premature stop on unmerged branch & unfinished next steps')
    assert.equal(turnState.goalContinuations, 1)
    assert.equal(thread.goalLedger.status, 'active')
    assert.equal(thread.goalLedger.iteration, 2)
    assert.equal(loopMessages.length, 2)
    assert.match(loopMessages[1].content, /\[GOAL_AUTOPILOT_CONTINUE/)
    assert.ok(events.some((e) => e.type === 'goal.autopilot_continued'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v13.8: evaluateGoalStopGuard enforces all 4 circuit breakers fail-closed', () => {
  const makeActiveThread = () => {
    const th = { id: 'th_cb', title: 'Big Refactor', autoContinueOnWakeup: true, messages: [] }
    initOrUpdateGoalLedger(th, {
      objective: 'Complete big refactor',
      milestones: [
        { id: 'M1', title: 'Phase 1', status: 'done' },
        { id: 'M2', title: 'Phase 2', status: 'pending' }
      ],
      maxIterations: 4,
      maxNoProgressRounds: 2,
      now: 1_000_000
    })
    return th
  }

  // 1. User control / non-autonomous / read-only / pending attention -> allow stop
  assert.equal(
    evaluateGoalStopGuard({ thread: { ...makeActiveThread(), autoContinueOnWakeup: false }, policy: { autonomousDelivery: true } }).shouldContinue,
    false
  )
  assert.equal(
    evaluateGoalStopGuard({ thread: makeActiveThread(), policy: { autonomousDelivery: false } }).shouldContinue,
    false
  )
  const roThread = makeActiveThread()
  roThread.messages.push({ role: 'user', content: '只读排查，禁止改代码' })
  assert.equal(
    evaluateGoalStopGuard({ thread: roThread, policy: { autonomousDelivery: true } }).reason,
    'read_only_constraint_active'
  )

  // 2. Active jobs in flight -> allow mid-batch progress reply
  assert.equal(
    evaluateGoalStopGuard({ thread: makeActiveThread(), policy: { autonomousDelivery: true }, activeJobCount: 2 }).reason,
    'jobs_still_in_flight'
  )

  // 3. No-progress stall circuit breaker halts after maxNoProgressRounds identical fingerprints
  const stallThread = makeActiveThread()
  const sameGit = { head: 'abc123', branch: 'main', dirtyCount: 0 }
  const first = evaluateGoalStopGuard({
    thread: stallThread,
    policy: { autonomousDelivery: true },
    draftReply: 'Phase 1 done, next step Phase 2',
    gitSnapshot: sameGit,
    nowMs: 1_001_000
  })
  assert.equal(first.shouldContinue, true)
  stallThread.goalLedger.lastProgressFingerprint = first.fingerprint
  stallThread.goalLedger.noProgressStreak = 1
  const stalled = evaluateGoalStopGuard({
    thread: stallThread,
    policy: { autonomousDelivery: true },
    draftReply: 'Still working on Phase 2',
    gitSnapshot: sameGit,
    nowMs: 1_002_000
  })
  assert.equal(stalled.shouldContinue, false)
  assert.equal(stalled.reason, 'no_progress_stall')
  assert.equal(stallThread.goalLedger.status, 'halted')

  // 4. Max iterations & human blocker & explicit GOAL_VERIFIED_COMPLETE -> allow stop cleanly
  const maxIterThread = makeActiveThread()
  maxIterThread.goalLedger.iteration = 4
  assert.equal(
    evaluateGoalStopGuard({ thread: maxIterThread, policy: { autonomousDelivery: true }, draftReply: 'partial' }).reason,
    'max_iterations_reached'
  )

  const blockerThread = makeActiveThread()
  assert.equal(
    evaluateGoalStopGuard({
      thread: blockerThread,
      policy: { autonomousDelivery: true },
      draftReply: '缺少外部 API token 凭据，需要你提供后才能继续。'
    }).reason,
    'human_blocker_passthrough'
  )

  const doneThread = makeActiveThread()
  assert.equal(
    evaluateGoalStopGuard({
      thread: doneThread,
      policy: { autonomousDelivery: true },
      draftReply: `全部验收通过并已合入 main。${GOAL_VERIFIED_COMPLETE_TOKEN}`
    }).reason,
    'goal_verified_complete'
  )
  assert.equal(doneThread.goalLedger.status, 'completed')
})

test('v13.8: Orca 1.4.322 real launch (`kind: structured`) and send (`receipt.requestId`) schemas parse cleanly', () => {
  const realLaunch = {
    ok: true,
    result: {
      outcome: {
        kind: 'structured',
        sessionId: 'd536a89b-1ff0-4d8c-9400-90a4e32a8a66',
        handle: 'structured-agent-session-d536a89b-1ff0-4d8c-9400-90a4e32a8a66'
      },
      receipt: { mode: 'structured', detail: 'Started a structured chat session, as requested.' }
    }
  }
  const parsedLaunch = extractLaunchedChatSession(realLaunch)
  assert.equal(parsedLaunch.ok, true)
  assert.equal(parsedLaunch.kind, 'structured')
  assert.equal(parsedLaunch.sessionId, 'orca_session_id:d536a89b-1ff0-4d8c-9400-90a4e32a8a66')

  const realSend = {
    ok: true,
    result: {
      status: 'accepted',
      receipt: { requestId: '3007082f-d131-480d-9174-bfdac53699ee' },
      mutation: { requestId: '3007082f-d131-480d-9174-bfdac53699ee', replayed: false }
    }
  }
  assert.equal(extractSendRequestId(realSend), '3007082f-d131-480d-9174-bfdac53699ee')
})
