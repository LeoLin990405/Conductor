/**
 * tests/prefix-ledger.test.mjs — Conductor v12.1 Content-Addressed Prefix Ledger & Epoch Compaction Tests
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as orchestratorBarrel from '../worker/orchestrator/index.mjs'
import {
  DEFAULT_PREFIX_EPOCH_SIZE,
  DEFAULT_PREFIX_KEEP_RECENT,
  DEFAULT_PREFIX_TRIGGER_CHARS,
  compactWithPrefixLedger,
  computeMessagesPrefixSha256,
  createPrefixLedgerState,
  extractToolMessageAnchors,
  summarizePrefixLedgerTelemetry
} from '../worker/orchestrator/prefix-ledger.mjs'
import { compactFreehandLoopMessages } from '../worker/orchestrator/freehand-runtime.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir(prefix = 'cond-v121-prefix-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockSuperAgent(repoDir) {
  return {
    refreshEnvironment: async () => {},
    getSnapshot: () => ({
      roster: [
        {
          id: 'claude',
          label: 'Claude',
          orcaAgent: 'claude',
          vendor: 'anthropic',
          available: true,
          depleted: false,
          remainingPct: 85,
          tier: 'flagship',
          roles: ['architect', 'implement', 'review', 'debug', 'research'],
          defaultModel: 'claude-opus-4-6'
        }
      ],
      worktrees: [
        {
          id: 'wt-prefix',
          path: repoDir,
          displayName: 'prefix-demo',
          folderName: 'prefix-demo',
          remoteRepoName: 'prefix-demo',
          branch: 'main',
          active: true
        }
      ],
      projects: [],
      policy: {
        confirmBeforeDispatch: 'off',
        decisionHarness: {
          guard: 'off',
          supervision: 'off',
          grounding: 'off',
          memoryGate: 'off',
          contextReadiness: 'off'
        }
      },
      circuitBreaker: { tripped: false }
    })
  }
}

async function waitUntilSettled(mgr, threadId, timeoutMs = 6000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const snap = mgr.getSnapshot(threadId)
    const last = snap.activeThread?.messages?.at(-1)
    if (last && last.role === 'assistant' && !['thinking', 'delegating', 'synthesizing'].includes(last.status)) {
      return snap
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  return mgr.getSnapshot(threadId)
}

test('orchestrator/index.mjs cleanly exports all prefix-ledger symbols with referential identity', () => {
  assert.strictEqual(orchestratorBarrel.createPrefixLedgerState, createPrefixLedgerState)
  assert.strictEqual(orchestratorBarrel.computeMessagesPrefixSha256, computeMessagesPrefixSha256)
  assert.strictEqual(orchestratorBarrel.compactWithPrefixLedger, compactWithPrefixLedger)
  assert.strictEqual(orchestratorBarrel.summarizePrefixLedgerTelemetry, summarizePrefixLedgerTelemetry)
  assert.equal(DEFAULT_PREFIX_KEEP_RECENT, 4)
  assert.equal(DEFAULT_PREFIX_EPOCH_SIZE, 6)
  assert.equal(DEFAULT_PREFIX_TRIGGER_CHARS, 18000)
})

test('prefix stays 100% byte-identical across consecutive multi-turn appends below epoch threshold, then batch-freezes once per epoch', () => {
  const ledger = createPrefixLedgerState()
  const messages = [
    { role: 'user', content: '[Workspace Grounding: demo]\nrepo facts', _isGrounding: true },
    { role: 'user', content: 'Implement feature X cleanly' }
  ]

  let prevSha = null
  let prevLen = 0

  // Turns 1..9: keepRecentResults=4, epochSize=6 -> at most 5 unfrozen early tool msgs (< 6)
  for (let turn = 1; turn <= 9; turn += 1) {
    messages.push({ role: 'assistant', content: `{"action":"board","op":"brief","turn":${turn}}` })
    messages.push({
      role: 'user',
      content: `[BOARD op=brief ok=true]\nBrief snapshot for turn ${turn}\n[METER] step=${turn}/15`
    })

    if (prevLen > 0) {
      assert.equal(
        computeMessagesPrefixSha256(messages, prevLen),
        prevSha,
        `turn ${turn}: all preceding messages before append must be byte-identical`
      )
    }

    const res = compactWithPrefixLedger(messages, ledger, {
      keepRecentResults: 4,
      epochSize: 6,
      triggerChars: 18000
    })
    assert.equal(res.compacted, false, `turn ${turn} must not trigger epoch freeze yet`)
    assert.equal(res.compactedCount, 0)
    assert.equal(res.epoch, 0)
    assert.equal(res.prefixPreserved, true)
    assert.equal(res.prefixMutated, false)

    if (prevLen > 0) {
      assert.equal(
        computeMessagesPrefixSha256(messages, prevLen),
        prevSha,
        `turn ${turn}: compaction below threshold must never mutate prior prefix`
      )
    }
    prevSha = res.prefixSha256
    prevLen = messages.length
  }

  assert.equal(ledger.preservedTurns, 9)
  assert.equal(ledger.mutatedTurns, 0)
  assert.equal(ledger.epoch, 0)

  // Turn 10: now 10 tool messages -> 6 unfrozen early tool messages (>= epochSize 6) -> Epoch 1 freeze!
  messages.push({ role: 'assistant', content: '{"action":"board","op":"brief","turn":10}' })
  messages.push({
    role: 'user',
    content: '[BOARD op=brief ok=true]\nBrief snapshot for turn 10\n[METER] step=10/15'
  })

  const epoch1 = compactWithPrefixLedger(messages, ledger, {
    keepRecentResults: 4,
    epochSize: 6,
    triggerChars: 18000
  })
  assert.equal(epoch1.compacted, true)
  assert.equal(epoch1.compactedCount, 6)
  assert.ok(epoch1.compactedChars > 0)
  assert.equal(epoch1.epoch, 1)
  assert.equal(epoch1.prefixMutated, true)
  assert.equal(epoch1.prefixPreserved, false)
  assert.equal(ledger.frozenSnapshots.length, 1)

  const snap1 = ledger.frozenSnapshots[0]
  assert.equal(snap1.epoch, 1)
  assert.equal(snap1.compactedCount, 6)
  assert.equal(computeMessagesPrefixSha256(messages, snap1.upToIndex), snap1.prefixSha256)

  // Grounding & original user goal are untouched
  assert.equal(messages[0].content, '[Workspace Grounding: demo]\nrepo facts')
  assert.equal(messages[1].content, 'Implement feature X cleanly')

  // Strict idempotency: calling again on the same messages does zero work and mutates zero bytes
  const frozenBeforeRepeat = messages.slice(0, snap1.upToIndex).map((m) => m.content)
  const repeat = compactWithPrefixLedger(messages, ledger, {
    keepRecentResults: 4,
    epochSize: 6,
    triggerChars: 18000
  })
  assert.equal(repeat.compacted, false)
  assert.equal(repeat.compactedCount, 0)
  assert.equal(repeat.epoch, 1)
  assert.equal(repeat.prefixPreserved, true)
  assert.equal(repeat.prefixMutated, false)
  assert.equal(repeat.prefixSha256, epoch1.prefixSha256)
  assert.deepEqual(
    messages.slice(0, snap1.upToIndex).map((m) => m.content),
    frozenBeforeRepeat
  )

  // Turns 11..15 stay byte-identical after Epoch 1; Turn 16 triggers Epoch 2 without touching Epoch 1
  prevSha = repeat.prefixSha256
  prevLen = messages.length
  for (let turn = 11; turn <= 15; turn += 1) {
    messages.push({ role: 'assistant', content: `{"action":"memory","op":"read","turn":${turn}}` })
    messages.push({ role: 'user', content: `[MEMORY op=read ok=true]\nMemory read turn ${turn}` })
    const r = compactWithPrefixLedger(messages, ledger, { keepRecentResults: 4, epochSize: 6, triggerChars: 18000 })
    assert.equal(r.compacted, false)
    assert.equal(r.prefixPreserved, true)
    assert.equal(r.prefixMutated, false)
    assert.equal(computeMessagesPrefixSha256(messages, prevLen), prevSha)
    assert.equal(computeMessagesPrefixSha256(messages, snap1.upToIndex), snap1.prefixSha256)
    prevSha = r.prefixSha256
    prevLen = messages.length
  }

  // Turn 16 -> Epoch 2 freezes turns 7..12 while Epoch 1 prefix remains byte-for-byte identical
  messages.push({ role: 'assistant', content: '{"action":"memory","op":"read","turn":16}' })
  messages.push({ role: 'user', content: '[MEMORY op=read ok=true]\nMemory read turn 16' })
  const epoch2 = compactWithPrefixLedger(messages, ledger, { keepRecentResults: 4, epochSize: 6, triggerChars: 18000 })
  assert.equal(epoch2.compacted, true)
  assert.equal(epoch2.compactedCount, 6)
  assert.equal(epoch2.epoch, 2)
  assert.equal(ledger.totalCompactedMessages, 12)
  assert.equal(ledger.compactionCount, 2)
  assert.equal(
    computeMessagesPrefixSha256(messages, snap1.upToIndex),
    snap1.prefixSha256,
    'Epoch 1 frozen prefix must NEVER be re-compacted or altered by Epoch 2'
  )

  const telemetry = summarizePrefixLedgerTelemetry(ledger)
  assert.equal(telemetry.prefixEpoch, 2)
  assert.equal(telemetry.compactionCount, 2)
  assert.equal(telemetry.totalCompactedMessages, 12)
  assert.equal(telemetry.mutatedTurns, 2)
  assert.ok(telemetry.prefixCacheHitsEstimate > 0.85)
})

test('triggerChars threshold freezes early tool batch before epochSize and preserves all verifiable anchors', () => {
  const ledger = createPrefixLedgerState()
  const bigBody1 = [
    '[BASH exit=0 elapsed=14s]',
    'sa-verify:PASS #8ecc0cbcab3108c99eaf30f17cca5a07',
    'VERDICT: APPROVED',
    ' 4 files changed, 120 insertions(+), 18 deletions(-)',
    'A'.repeat(10000),
    '[output truncated; full log saved to /tmp/threads/t1/scratch/step-1.log]'
  ].join('\n')

  const bigBody2 = [
    '[BASH exitCode=1 elapsed=9s err=TEST_FAIL]',
    'receiptSha256=deadbeef12345678',
    'reviewVerdict: CHANGES_REQUESTED',
    'changedFilesCount=2',
    'B'.repeat(9500)
  ].join('\n')

  const messages = [
    { role: 'user', content: '[Editable Memory File]\nNever touch me' },
    { role: 'assistant', content: '{"action":"bash","command":"cmd1"}' },
    { role: 'user', content: bigBody1 },
    { role: 'assistant', content: '{"action":"bash","command":"cmd2"}' },
    { role: 'user', content: bigBody2, _logPath: '/tmp/threads/t1/scratch/step-2.log' },
    { role: 'assistant', content: '{"action":"bash","command":"cmd3"}' },
    { role: 'user', content: '[BASH exit=0 elapsed=1s]\nrecent-1' },
    { role: 'assistant', content: '{"action":"bash","command":"cmd4"}' },
    { role: 'user', content: '[BASH exit=0 elapsed=1s]\nrecent-2' }
  ]

  // Only 2 early unfrozen tool msgs (< epochSize 6), but > 19,500 chars (>= triggerChars 18000)
  const res = compactWithPrefixLedger(messages, ledger, {
    keepRecentResults: 2,
    epochSize: 6,
    triggerChars: 18000
  })

  assert.equal(res.compacted, true)
  assert.equal(res.compactedCount, 2)
  assert.equal(res.epoch, 1)
  assert.ok(res.compactedChars >= 19500)
  assert.equal(messages[0].content, '[Editable Memory File]\nNever touch me')

  // Verify every anchor on compacted message 1
  const c1 = messages[2].content
  assert.ok(c1.startsWith('[BASH exit=0 elapsed=14s]\n'))
  assert.match(c1, /compacted earlier tool output/)
  assert.match(c1, /epoch=1/)
  assert.match(c1, new RegExp(`origChars=${bigBody1.length}`))
  assert.match(c1, /exitCode=0/)
  assert.match(c1, /verdict=APPROVED/)
  assert.match(c1, /receiptSha256=8ecc0cbcab3108c99eaf30f17cca5a07/)
  assert.match(c1, /changedFilesCount=4/)
  assert.match(c1, /full log: \/tmp\/threads\/t1\/scratch\/step-1\.log/)

  // Verify every anchor on compacted message 2
  const c2 = messages[4].content
  assert.ok(c2.startsWith('[BASH exitCode=1 elapsed=9s err=TEST_FAIL]\n'))
  assert.match(c2, new RegExp(`origChars=${bigBody2.length}`))
  assert.match(c2, /exitCode=1/)
  assert.match(c2, /verdict=CHANGES_REQUESTED/)
  assert.match(c2, /receiptSha256=deadbeef12345678/)
  assert.match(c2, /changedFilesCount=2/)
  assert.match(c2, /full log: \/tmp\/threads\/t1\/scratch\/step-2\.log/)

  // Recent 2 results stay verbatim
  assert.match(messages[6].content, /recent-1/)
  assert.match(messages[8].content, /recent-2/)

  // Direct anchor extractor sanity check on FAIL verdict
  const failAnchors = extractToolMessageAnchors({
    role: 'user',
    content: '[VERIFY]\nsa-verify:FAIL #0123456789abcdef\nexit=2\n1 file changed'
  })
  assert.equal(failAnchors.verdict, 'FAIL')
  assert.equal(failAnchors.receiptSha256, '0123456789abcdef')
  assert.equal(failAnchors.exitCode, 2)
  assert.equal(failAnchors.changedFilesCount, 1)
})

test('compactFreehandLoopMessages supports epoch_ledger default, sliding fallback, and backwards-compatible stateless calls', () => {
  // 1. Explicit strategy: 'sliding' mutates immediately on every step beyond keepRecentResults
  const slidingMsgs = Array.from({ length: 5 }, (_, i) => ({
    role: 'user',
    content: `[BASH exit=0]\nbody-${i}`
  }))
  const s1 = compactFreehandLoopMessages(slidingMsgs, { keepRecentResults: 4, strategy: 'sliding' })
  assert.equal(s1.strategy, 'sliding')
  assert.equal(s1.compacted, true)
  assert.equal(s1.compactedCount, 1)
  assert.equal(s1.prefixMutated, true)
  assert.equal(s1.prefixPreserved, false)
  assert.match(slidingMsgs[0].content, /compacted earlier tool output/)

  // 2. Explicit strategy: 'epoch_ledger' with ledgerState preserves prefix until epochSize is met
  const ledger = createPrefixLedgerState()
  const epochMsgs = Array.from({ length: 5 }, (_, i) => ({
    role: 'user',
    content: `[BASH exit=0]\nbody-${i}`
  }))
  const e1 = compactFreehandLoopMessages(epochMsgs, {
    keepRecentResults: 4,
    strategy: 'epoch_ledger',
    ledgerState: ledger,
    epochSize: 6
  })
  assert.equal(e1.strategy, 'epoch_ledger')
  assert.equal(e1.compacted, false)
  assert.equal(e1.compactedCount, 0)
  assert.equal(e1.epoch, 0)
  assert.equal(e1.prefixPreserved, true)
  assert.equal(e1.prefixMutated, false)
  assert.equal(typeof e1.prefixSha256, 'string')
  assert.equal(e1.prefixSha256.length, 64)
  assert.equal(epochMsgs[0].content, '[BASH exit=0]\nbody-0')

  // 3. Explicit strategy: 'epoch_ledger' without ledgerState creates ephemeral ledger and honors epochSize=6
  const eNoLedger = compactFreehandLoopMessages(epochMsgs, {
    keepRecentResults: 4,
    strategy: 'epoch_ledger'
  })
  assert.equal(eNoLedger.strategy, 'epoch_ledger')
  assert.equal(eNoLedger.compacted, false)
  assert.equal(eNoLedger.prefixPreserved, true)
})

test('turn-executor wires per-thread prefixLedger, preserves wire prefix across steps, triggers recordCompactionEvent on epoch freeze, and emits turn telemetry', async () => {
  const tmpDir = makeTmpDir('cond-v121-turn-')
  const repoDir = path.join(tmpDir, 'prefix-demo')
  fs.mkdirSync(repoDir, { recursive: true })

  let stepCalls = 0
  const observedWireBatches = []

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'super-threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    maxFreehandSteps: 14,
    superAgent: makeMockSuperAgent(repoDir),
    diffStatReader: async () => '',
    workspaceBriefReader: () => 'prefix-demo brief',
    memfwRecaller: null,
    skillHubRecaller: null,
    externalSyncIntervalMs: 0,
    fetchImpl: async (_url, opts) => {
      stepCalls += 1
      const body = JSON.parse(opts.body)
      // Capture non-system messages sent over wire at each step
      observedWireBatches.push(body.messages.slice(1))

      // Steps 1..10 execute in-process board puts -> 10 tool messages trigger Epoch 1 on step 10!
      // Step 11 executes one more board op (post-epoch, prefix preserved).
      // Step 12 replies.
      const replyJson =
        stepCalls <= 11
          ? JSON.stringify({
              action: 'board',
              op: 'put',
              kind: 'finding',
              key: `k_${stepCalls}`,
              value: `value_${stepCalls}`
            })
          : JSON.stringify({
              action: 'reply',
              content: '已完成 11 步看板操作，前缀账本运行正常。'
            })
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ choices: [{ message: { content: replyJson } }] })
      }
    }
  })

  try {
    const sent = await mgr.sendMessage({ text: '连续写入 11 条看板记录并汇总' })
    const snap = await waitUntilSettled(mgr, sent.threadId)
    const asst = snap.activeThread.messages.at(-1)

    assert.equal(asst.status, 'done')
    assert.equal(stepCalls, 12)
    assert.equal(observedWireBatches.length, 12)

    // Verify wire-level prefix immutability across steps 1..10 (before Epoch 1 triggers after step 10!)
    for (let i = 1; i < 10; i += 1) {
      const prevBatch = observedWireBatches[i - 1]
      const currBatch = observedWireBatches[i]
      assert.equal(
        computeMessagesPrefixSha256(currBatch, prevBatch.length),
        computeMessagesPrefixSha256(prevBatch, prevBatch.length),
        `wire prefix must stay byte-identical between step ${i} and step ${i + 1} before Epoch 1`
      )
    }

    // Step 11 sees Epoch 1 compacted prefix (different from step 10), and Step 12 keeps Step 11's prefix intact!
    const batch10 = observedWireBatches[9]
    const batch11 = observedWireBatches[10]
    const batch12 = observedWireBatches[11]
    assert.notEqual(
      computeMessagesPrefixSha256(batch11, batch10.length),
      computeMessagesPrefixSha256(batch10, batch10.length),
      'Epoch 1 freeze after step 10 should compact early batch once'
    )
    assert.equal(
      computeMessagesPrefixSha256(batch12, batch11.length),
      computeMessagesPrefixSha256(batch11, batch11.length),
      'wire prefix must remain byte-identical after Epoch 1 freeze'
    )

    // Verify assistantMsg.meter carries prefix telemetry
    assert.equal(asst.meter.prefixEpoch, 1)
    assert.equal(asst.meter.totalToolTurns, 11)
    assert.equal(asst.meter.prefixMutatedTurns, 1)
    assert.equal(asst.meter.prefixMutated, true)
    assert.ok(asst.meter.prefixCacheHitsEstimate >= 0.9)
    assert.ok(asst.meter.compactedChars > 0)
    assert.equal(typeof asst.meter.prefixSha256, 'string')

    // Verify Sigma Delayed Memory Gate received recordCompactionEvent when Epoch 1 froze
    assert.equal(snap.activeThread.memoryGateState?.compactionCount, 1)
    assert.equal(snap.activeThread.memoryGateState?.totalDroppedMessages, 6)

    // Verify turn.completed event in events.jsonl emits DET-13 auditable telemetry
    const evRes = mgr.readEvents(sent.threadId, { limit: 60 })
    const completedEv = evRes.events.find((e) => e.type === 'turn.completed')
    assert.ok(completedEv, 'expected turn.completed event')
    assert.equal(completedEv.payload.prefixEpoch, 1)
    assert.equal(completedEv.payload.totalToolTurns, 11)
    assert.equal(completedEv.payload.prefixMutatedTurns, 1)
    assert.equal(completedEv.payload.prefixPreservedTurns, 10)
    assert.equal(completedEv.payload.prefixMutated, true)
    assert.ok(completedEv.payload.prefixCacheHitsEstimate >= 0.9)
    assert.ok(completedEv.payload.compactedChars > 0)
    assert.equal(typeof completedEv.payload.prefixSha256, 'string')

    // Verify _prefixLedger did NOT pollute super-threads.json on disk
    const persistedRaw = fs.readFileSync(path.join(tmpDir, 'super-threads.json'), 'utf8')
    assert.equal(persistedRaw.includes('_prefixLedger'), false, 'in-memory _prefixLedger must not pollute disk JSON')
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
