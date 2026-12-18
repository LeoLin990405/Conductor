import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  MAX_TRANSPORT_SNAPSHOT_BYTES,
  slimDelegationForTransport,
  slimDispatchApprovalForTransport,
  slimMessageForTransport,
  slimSnapshotForTransport,
  toPureJson
} from '../worker/chat-ipc-transport.mjs'
import {
  DEFAULT_THREADS_PATH,
  MAX_PERSISTED_MSGS_PER_THREAD,
  MAX_PERSISTED_THREADS,
  buildInstantWorkspaceBrief,
  buildWakeupJobExcerpt,
  collectThreadJobsHistory,
  compactThreadsForDisk,
  diffChangedFiles,
  extractCleanThreadTitle,
  formatCleanWakeupWorkerLabel,
  inferLegacyAnchorWorktree,
  isConcreteWorktreeSelector,
  isWorkbenchArtifactPath,
  loadThreadsSync,
  mergeChangedFileLists,
  readStepDetailFromThreads,
  saveThreadsSync,
  searchStepLogsInThreads,
  serializeJobSummary,
  syncThreadPinnedWorktree
} from '../worker/chat-thread-store.mjs'
import {
  analyzeParallelBatchPlan,
  applyApprovedDispatchOverrides,
  buildThreadSummary,
  buildThreadsOverview,
  detectVerifiedTestPass,
  findUnansweredAttention,
  matchUserExplicitAgent,
  resolveUnifiedWorkerDispatch,
  resolveWorktreeInfo,
  shellQuote
} from '../worker/chat-routing-helpers.mjs'
import { createWorkerRuntime } from '../worker/main.mjs'
import { appendThreadEvent } from '../worker/event-store.mjs'
import * as supervisorChat from '../worker/supervisor-chat.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WORKER_DIR = path.resolve(__dirname, '..', 'worker')

function makeTmpDir(prefix = 'conductor-v83-mod-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSampleRoster() {
  return [
    {
      id: 'claude',
      label: 'Claude',
      orcaAgent: 'claude',
      vendor: 'anthropic',
      available: true,
      depleted: false,
      remainingPct: 80,
      tier: 'flagship',
      roles: ['architect', 'implement', 'review', 'debug', 'research'],
      defaultModel: 'claude-opus-4-6'
    },
    {
      id: 'codex',
      label: 'Codex',
      orcaAgent: 'codex',
      vendor: 'openai',
      available: true,
      depleted: false,
      remainingPct: 85,
      tier: 'flagship',
      roles: ['architect', 'implement', 'review', 'debug', 'research'],
      defaultModel: 'gpt-5.4'
    },
    {
      id: 'glm-53',
      label: 'GLM',
      orcaAgent: 'zcode',
      vendor: 'zhipu',
      available: true,
      depleted: false,
      remainingPct: 95,
      tier: 'economy',
      roles: ['implement', 'review', 'debug', 'research'],
      defaultModel: 'glm-5'
    }
  ]
}

// ---------------------------------------------------------------------------
// 1. chat-ipc-transport.mjs
// ---------------------------------------------------------------------------

test('chat-ipc-transport: toPureJson strips undefined and slimSnapshotForTransport enforces 180 KiB wire budget while retaining groundingCheck and guardVerdict', () => {
  const cleaned = toPureJson({ a: 1, b: undefined, nested: { keep: true, drop: undefined } })
  assert.deepEqual(cleaned, { a: 1, nested: { keep: true } })
  assert.equal('b' in cleaned, false)

  // Live working delegation retains streaming progress & watchdog metadata
  const workingDeleg = slimDelegationForTransport({
    key: 'd_live',
    title: 'Run tests',
    role: 'worker',
    agentId: 'codex',
    status: 'working',
    progressTail: 'X'.repeat(500),
    traceEvents: Array.from({ length: 20 }, (_, i) => ({ kind: 'step', detail: `t${i}` })),
    timeoutSec: 300,
    maxSec: 600,
    idleSec: 120,
    activityState: 'active',
    procCount: 3
  })
  assert.equal(workingDeleg.progressTail.length, 240)
  assert.equal(workingDeleg.traceEvents.length, 12)
  assert.equal(workingDeleg.procCount, 3)

  // Settled approval slims payloads while keeping guardTriggered + guardVerdict
  const guardVerdict = { status: 'FAIL', reason: 'high-risk unreviewed push', severity: 'high' }
  const slimApproval = slimDispatchApprovalForTransport({
    id: 'ap_1',
    status: 'approved',
    decision: 'approved',
    guardTriggered: true,
    resolvedAt: 1700000001000,
    extraHugeField: 'Z'.repeat(5000),
    items: [
      {
        index: 0,
        isWorker: true,
        label: 'Implement feature',
        role: 'implement',
        agentId: 'claude',
        model: 'opus',
        mode: 'build',
        effort: 'high',
        context: 'auto',
        guardVerdict,
        chosen: { agentId: 'codex', model: 'gpt-5.4', mode: 'build', effort: 'medium', context: 'auto' }
      }
    ]
  })
  assert.equal(slimApproval.guardTriggered, true)
  assert.deepEqual(slimApproval.items[0].guardVerdict, guardVerdict)
  assert.equal(slimApproval.items[0].agentId, 'codex')
  assert.equal(slimApproval.extraHugeField, undefined)

  // Pending approval is returned intact
  const pendingAp = { id: 'ap_pending', status: 'pending', guardTriggered: true, items: [{ index: 0, guardVerdict }] }
  assert.deepEqual(slimDispatchApprovalForTransport(pendingAp), pendingAp)

  // Message slimming preserves groundingCheck
  const groundingCheck = { status: 'PASS', revised: true, checkedAt: 1700000002000 }
  const slimMsg = slimMessageForTransport(
    {
      id: 'm_ground',
      role: 'assistant',
      status: 'done',
      content: 'ok',
      createdAt: 1700000002000,
      groundingCheck,
      dispatchApproval: {
        id: 'ap_2',
        status: 'approved',
        decision: 'approved',
        guardTriggered: true,
        resolvedAt: 1700000001500,
        items: [{ index: 0, isWorker: true, label: 'Edit', role: 'implement', agentId: 'codex', guardVerdict }]
      }
    },
    { isRecentMsg: true }
  )
  assert.deepEqual(slimMsg.groundingCheck, groundingCheck)
  assert.equal(slimMsg.dispatchApproval.guardTriggered, true)
  assert.deepEqual(slimMsg.dispatchApproval.items[0].guardVerdict, guardVerdict)

  // Oversized > 1 MiB snapshot must compress below MAX_TRANSPORT_SNAPSHOT_BYTES (180 KiB)
  // and Stage 3 must preserve an unanswered attention even if it sits outside the last 14 messages
  const hugeMessages = Array.from({ length: 60 }, (_, i) => ({
    id: `msg_${i}`,
    role: 'assistant',
    status: i === 25 ? 'awaiting_answer' : 'done',
    content: `Round ${i}: ${'B'.repeat(24000)}`,
    createdAt: 1700000000000 + i * 1000,
    ...(i === 25 ? { attention: { question: 'Need approval for migration?' } } : {}),
    ...(i === 59
      ? {
          groundingCheck,
          dispatchApproval: {
            id: 'ap_last',
            status: 'approved',
            decision: 'approved',
            guardTriggered: true,
            resolvedAt: 1700000060000,
            items: [{ index: 0, isWorker: true, label: 'Final', role: 'implement', agentId: 'codex', guardVerdict }]
          }
        }
      : {}),
    delegations: [
      {
        key: `k_${i}`,
        title: `Step ${i}`,
        role: 'worker',
        agentId: 'codex',
        status: 'done',
        output: 'O'.repeat(12000),
        command: `sa-worker "${'C'.repeat(400)}"`,
        traceEvents: Array.from({ length: 25 }, (_, j) => ({ kind: 'read', detail: `f_${j}` }))
      }
    ]
  }))
  const rawSnap = {
    mode: 'freehand-single-pane-supervisor',
    threads: [{ id: 't1', title: 'Large Thread' }],
    activeThread: { id: 't1', messages: hugeMessages },
    experience: { recent: Array.from({ length: 40 }, (_, i) => ({ id: i, payload: 'E'.repeat(1500) })) }
  }
  const rawBytes = Buffer.byteLength(JSON.stringify(rawSnap), 'utf8')
  assert.ok(rawBytes > 1024 * 1024, `expected >1 MiB raw snapshot, got ${rawBytes}`)

  const slimSnap = slimSnapshotForTransport(rawSnap)
  const slimBytes = Buffer.byteLength(JSON.stringify(slimSnap), 'utf8')
  assert.ok(slimBytes <= MAX_TRANSPORT_SNAPSHOT_BYTES, `expected <= ${MAX_TRANSPORT_SNAPSHOT_BYTES}, got ${slimBytes}`)

  // Unanswered attention outside last 14 messages is preserved by Stage 3
  assert.ok(
    slimSnap.activeThread.messages.some((m) => m.id === 'msg_25' && m.attention?.question === 'Need approval for migration?'),
    'unanswered attention outside last 14 messages must not be silently dropped'
  )

  // Latest message preserves groundingCheck and guardVerdict even after progressive compression
  const lastMsg = slimSnap.activeThread.messages.at(-1)
  assert.deepEqual(lastMsg.groundingCheck, groundingCheck)
  assert.equal(lastMsg.dispatchApproval.guardTriggered, true)
  assert.deepEqual(lastMsg.dispatchApproval.items[0].guardVerdict, guardVerdict)
})

// ---------------------------------------------------------------------------
// 2. chat-thread-store.mjs
// ---------------------------------------------------------------------------

test('chat-thread-store: disk compaction caps threads/messages, atomic save/load recovers interrupted turns with 0600 mode', () => {
  assert.equal(typeof DEFAULT_THREADS_PATH, 'string')
  assert.equal(MAX_PERSISTED_THREADS, 30)
  assert.equal(MAX_PERSISTED_MSGS_PER_THREAD, 120)

  const manyThreads = Array.from({ length: 38 }, (_, ti) => ({
    id: `th_${ti}`,
    title: `Thread ${ti}`,
    messages:
      ti === 0
        ? Array.from({ length: 145 }, (_, mi) => ({
            id: `m_${mi}`,
            role: 'assistant',
            status: mi === 144 ? 'thinking' : 'done',
            content: `msg ${mi}`,
            recalledMemories: Array.from({ length: 9 }, (_, ri) => ({
              id: `rm_${ri}`,
              title: `Mem ${ri}`,
              body: 'Y'.repeat(3000),
              snippet: 'S'.repeat(250)
            })),
            delegations:
              mi === 0
                ? [
                    {
                      key: 'd1',
                      status: 'done',
                      logPath: '/tmp/fake.log',
                      output: 'Q'.repeat(4000),
                      traceEvents: Array.from({ length: 40 }, (_, k) => ({ kind: 'step', k }))
                    }
                  ]
                : []
          }))
        : []
  }))

  const compacted = compactThreadsForDisk(manyThreads)
  assert.equal(compacted.length, MAX_PERSISTED_THREADS)
  assert.equal(compacted[0].messages.length, MAX_PERSISTED_MSGS_PER_THREAD)
  // Settled message is slimmed; last active message stays intact
  const settled = compacted[0].messages[0]
  assert.equal(settled.recalledMemories.length, 6)
  assert.equal(settled.recalledMemories[0].body, undefined)
  assert.ok(settled.recalledMemories[0].snippet.length <= 140)
  const active = compacted[0].messages.at(-1)
  assert.equal(active.status, 'thinking')
  assert.equal(active.recalledMemories.length, 9)
  assert.equal(active.recalledMemories[0].body.length, 3000)

  // Atomic save + reload recovery
  const tmpDir = makeTmpDir()
  try {
    const storePath = path.join(tmpDir, 'nested', 'threads.json')
    const toSave = [
      {
        id: 'th_crash',
        title: 'Crash Recovery',
        worktreeSelector: 'active',
        messages: [
          { id: 'u1', role: 'user', content: 'do work' },
          {
            id: 'a1',
            role: 'assistant',
            status: 'delegating',
            worktreePath: '/tmp/sample-repo',
            worktreeName: 'sample-repo',
            delegations: [{ key: 'd1', status: 'working', title: 'step1' }]
          },
          {
            id: 'a2',
            role: 'assistant',
            status: 'awaiting_dispatch',
            dispatchApproval: { id: 'ap_x', status: 'pending', items: [] }
          }
        ]
      }
    ]
    saveThreadsSync(toSave, storePath)
    assert.equal(fs.existsSync(storePath), true)
    const filesInDir = fs.readdirSync(path.dirname(storePath))
    assert.deepEqual(filesInDir, ['threads.json'], 'atomic save must leave zero .tmp files behind')
    if (process.platform !== 'win32') {
      const mode = fs.statSync(storePath).mode & 0o777
      assert.equal(mode, 0o600)
    }

    const loaded = loadThreadsSync(storePath, {
      validateHostFn: (h) => h,
      getLocalHostIdFn: () => 'local-test'
    })
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].engine, 'freehand')
    assert.equal(loaded[0].targetHost, 'local-test')
    assert.equal(loaded[0].worktreeSelector, 'path:/tmp/sample-repo')
    assert.equal(loaded[0].messages[1].status, 'error')
    assert.equal(loaded[0].messages[1].delegations[0].status, 'cancelled')
    assert.equal(loaded[0].messages[2].status, 'error')
    assert.equal(loaded[0].messages[2].dispatchApproval.decision, 'expired')

    // Missing or corrupt store returns [] fail-open
    assert.deepEqual(loadThreadsSync(path.join(tmpDir, 'missing.json')), [])
    const corruptPath = path.join(tmpDir, 'corrupt.json')
    fs.writeFileSync(corruptPath, '{not-json', 'utf8')
    assert.deepEqual(loadThreadsSync(corruptPath), [])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('chat-thread-store: title, wakeup label/excerpt, job history, step detail/search, and worktree pinning helpers work in isolation', () => {
  assert.equal(extractCleanThreadTitle('  hello\n   world  '), 'hello world')
  assert.equal(extractCleanThreadTitle('/review ### \u001b[31mFix auth bug\u001b[0m'), 'Fix auth bug')
  assert.equal(extractCleanThreadTitle('fallback', '  Explicit Title  '), 'Explicit Title')
  assert.equal(extractCleanThreadTitle(''), '新协作对话')
  assert.equal(extractCleanThreadTitle('a'.repeat(50)).length, 36)
  assert.equal(extractCleanThreadTitle('a'.repeat(50), { maxChars: 32 }).length, 32)
  assert.equal(extractCleanThreadTitle('x', 'b'.repeat(90)).length, 64)

  assert.equal(formatCleanWakeupWorkerLabel('Codex', 'codex', 'gpt-5.4 · 默认'), 'Codex · gpt-5.4')
  assert.equal(formatCleanWakeupWorkerLabel('Claude', 'claude', 'claude'), 'Claude')

  const excerpt = buildWakeupJobExcerpt({
    output: '[sa-worker] meta line\n{"type":"delta"}\nFirst real line\nSecond real line'
  })
  assert.equal(excerpt, 'First real line\nSecond real line')

  assert.equal(isConcreteWorktreeSelector('active'), false)
  assert.equal(isConcreteWorktreeSelector('id:wt_1'), true)
  const anchor = inferLegacyAnchorWorktree({
    messages: [{ role: 'assistant', worktreePath: '/opt/demo-repo/', worktreeName: 'demo-repo' }]
  })
  assert.deepEqual(anchor, { path: '/opt/demo-repo', name: 'demo-repo' })

  // syncThreadPinnedWorktree canonicalizes path:... -> id:...
  const thPin = { worktreeSelector: 'path:/opt/demo-repo', worktreePath: '/opt/demo-repo', worktreeName: '' }
  const mutated = syncThreadPinnedWorktree(thPin, {
    worktrees: [{ id: 'wt_42', path: '/opt/demo-repo', displayName: 'demo-repo' }]
  })
  assert.equal(mutated, true)
  assert.equal(thPin.worktreeSelector, 'id:wt_42')
  assert.equal(thPin.worktreeName, 'demo-repo')

  // serializeJobSummary + collectThreadJobsHistory + readStepDetailFromThreads + searchStepLogsInThreads
  const tmpDir = makeTmpDir('conductor-v83-logs-')
  try {
    const logPath = path.join(tmpDir, 'step1.log')
    fs.writeFileSync(logPath, 'line 1\nneedle-token-v83 found here\nline 3\n', 'utf8')
    const threads = [
      {
        id: 'th_1',
        title: 'Demo',
        messages: [
          {
            id: 'm_1',
            role: 'assistant',
            createdAt: 1700000000000,
            delegations: [
              {
                key: 'k1',
                jobId: 'job_done',
                title: 'Inspect repo',
                role: 'worker',
                agentId: 'codex',
                status: 'done',
                output: 'short preview',
                logPath
              }
            ]
          }
        ]
      }
    ]
    const liveSummary = serializeJobSummary({
      id: 'job_live',
      threadId: 'th_1',
      turnId: 'm_2',
      pillKey: 'k2',
      status: 'running',
      startedAt: Date.now() - 1000,
      pill: { title: 'Live step', agentId: 'claude', role: 'worker' }
    })
    assert.equal(liveSummary.jobId, 'job_live')
    assert.equal(liveSummary.status, 'running')

    const history = collectThreadJobsHistory(threads[0], [
      {
        id: 'job_live',
        threadId: 'th_1',
        turnId: 'm_2',
        pillKey: 'k2',
        status: 'running',
        startedAt: Date.now() - 1000,
        pill: { title: 'Live step', agentId: 'claude', role: 'worker' }
      }
    ])
    assert.equal(history[0].jobId, 'job_live')
    assert.equal(history[1].jobId, 'job_done')

    const detail = readStepDetailFromThreads(threads, { threadId: 'th_1', pillKey: 'k1' })
    assert.equal(detail.ok, true)
    assert.ok(detail.output.includes('needle-token-v83'))

    const search = searchStepLogsInThreads(threads, { query: 'needle-token-v83', threadId: 'th_1' })
    assert.equal(search.ok, true)
    assert.equal(search.matches.length, 1)
    assert.equal(search.matches[0].source, 'log')

    // buildInstantWorkspaceBrief on tmpDir with package.json
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'demo-pkg', description: 'brief test' }))
    const brief = buildInstantWorkspaceBrief(tmpDir)
    assert.ok(brief.includes('demo-pkg'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. chat-routing-helpers.mjs
// ---------------------------------------------------------------------------

test('chat-routing-helpers: parallel batch plan classifies repo builds vs scratch-only writers and flags collisions', () => {
  const plan = analyzeParallelBatchPlan([
    {
      meta: { isWorker: true },
      act: { command: 'sa-worker --role implement --mode build "只读分析仓库，不改仓库，把结论落盘到 $SA_SCRATCH_DIR/report.md"' }
    },
    {
      meta: { isWorker: true },
      act: { command: 'sa-worker --role implement --mode build --output-file $SA_SCRATCH_DIR/report.md "只读检查，禁止修改仓库"' }
    },
    {
      meta: { isWorker: true },
      act: { command: 'sa-worker --role implement --mode build "修改源码实现新功能并跑测试"' }
    }
  ])
  assert.equal(plan.scratchOnlyEntries.length, 2)
  assert.equal(plan.repoBuildEntries.length, 1)
  assert.equal(plan.conflictingFiles.has('report.md'), true)
  assert.equal(plan.conflictingFiles.get('report.md').length, 2)
})

test('chat-routing-helpers: resolveUnifiedWorkerDispatch enforces single-authority 6-tier priority and prevents foreign model leak', () => {
  const roster = makeSampleRoster()

  // Tier 1: user-explicit
  const explicit = resolveUnifiedWorkerDispatch({
    spec: { agent: 'codex', role: 'implement', model: 'gpt-5.4' },
    userText: '请用 Codex 来做这个重构',
    roster
  })
  assert.equal(explicit.authority, 'user-explicit')
  assert.equal(explicit.agent.id, 'codex')

  // Unprompted Brain --agent guess is NOT treated as user-explicit
  assert.equal(matchUserExplicitAgent('帮我重构代码', 'claude', roster), null)

  // Tier 2: role-binding
  const pinned = resolveUnifiedWorkerDispatch({
    spec: { agent: 'auto', role: 'implement' },
    userText: '实现功能',
    roster,
    livePolicy: { roleBindings: { implement: 'glm-53' } }
  })
  assert.equal(pinned.authority, 'role-binding')
  assert.equal(pinned.agent.id, 'glm-53')

  // Tier 3: paired-reviewer lock for review role
  const paired = resolveUnifiedWorkerDispatch({
    spec: { agent: 'auto', role: 'review' },
    userText: '审查改动',
    roster,
    pairedReviewer: { agentId: 'codex', model: 'gpt-5.4', effort: 'high' }
  })
  assert.equal(paired.authority, 'paired-reviewer')
  assert.equal(paired.agent.id, 'codex')

  // Tier 4: FuguNano trusted rule (honored in prefill, skipped in shadow)
  const trusted = resolveUnifiedWorkerDispatch({
    spec: { agent: 'claude', role: 'implement', model: 'claude-opus-4-6' },
    userText: '写一个小工具函数',
    roster,
    learnedRec: { status: 'trusted', agentId: 'glm-53', model: 'glm-5' },
    learningMode: 'prefill'
  })
  assert.equal(trusted.authority, 'fugu-trusted')
  assert.equal(trusted.agent.id, 'glm-53')
  // Foreign vendor model (claude-opus-4-6) must NOT leak onto rerouted glm-53
  assert.notEqual(trusted.profile?.model, 'claude-opus-4-6')

  // Tier 5: Decision model (honored in prefill, skipped in shadow)
  const dec = resolveUnifiedWorkerDispatch({
    spec: { agent: 'auto', role: 'implement' },
    userText: '修复测试',
    roster,
    decision: { engine: 'systemone', chosen: { agentId: 'glm-53', model: 'glm-5', effort: 'medium' } },
    learningMode: 'prefill'
  })
  assert.equal(dec.authority, 'systemone')
  assert.equal(dec.agent.id, 'glm-53')

  // Shadow mode bypasses trusted & decision model and falls through to codexbar-fallback
  const shadow = resolveUnifiedWorkerDispatch({
    spec: { agent: 'auto', role: 'implement' },
    userText: '修复测试',
    roster,
    learnedRec: { status: 'trusted', agentId: 'glm-53' },
    decision: { engine: 'systemone', chosen: { agentId: 'glm-53' } },
    learningMode: 'shadow'
  })
  assert.equal(shadow.authority, 'codexbar-fallback')
})

test('chat-routing-helpers: applyApprovedDispatchOverrides, findUnansweredAttention, buildThreadSummary, git/test utilities', () => {
  const roster = makeSampleRoster()
  const approvalItems = [
    {
      index: 0,
      isWorker: true,
      role: 'implement',
      agentId: 'claude',
      model: 'claude-opus-4-6',
      mode: 'build',
      effort: 'high',
      context: 'auto'
    }
  ]
  const bashActions = [{ command: 'sa-worker --agent claude --role implement "implement x"' }]
  const applied = applyApprovedDispatchOverrides({
    bashActions,
    approvalItems,
    overrideItems: [{ index: 0, agentId: 'codex', model: 'gpt-5.4', mode: 'build', effort: 'medium', context: 'auto' }],
    rememberRole: true,
    roster,
    policy: {},
    worktreeInfo: { folderName: 'demo-repo' }
  })
  assert.equal(applied.approvedBashActions.length, 1)
  assert.equal(applied.updatedItems.length, 1)
  assert.equal(applied.approvedBashActions[0]._userOverrode, true)
  assert.ok(applied.approvedBashActions[0].command.includes('--agent codex'))
  assert.equal(applied.roleBindingPatch.implement, 'codex')
  assert.equal(applied.lastImplementVendor, 'openai')
  assert.equal(approvalItems[0].chosen.agentId, 'codex')

  // Attention detection
  const threadWithAtt = {
    id: 'th_att',
    title: 'Attention Thread',
    createdAt: 50,
    updatedAt: 200,
    messages: [
      { id: 'm1', role: 'assistant', createdAt: 100, content: 'older', attention: { question: 'old?', answeredAt: 150 } },
      { id: 'm2', role: 'assistant', createdAt: 200, content: 'Confirming deploy plan', attention: { question: 'confirm deploy?' } }
    ]
  }
  const pending = findUnansweredAttention(threadWithAtt)
  assert.equal(pending?.msgId, 'm2')
  assert.equal(pending?.attention?.question, 'confirm deploy?')

  // Thread summary & overview
  const summary = buildThreadSummary(threadWithAtt, { running: false, runningJobsCount: 2, nowMs: 300, localHostId: 'local' })
  assert.equal(summary.id, 'th_att')
  assert.equal(summary.hasUnansweredAttention, true)
  assert.equal(summary.runningJobsCount, 2)
  assert.equal(summary.createdAt, 50)
  assert.ok(summary.lastPreview.includes('Confirming deploy plan'))
  assert.equal(summary.attention?.question, 'confirm deploy?')

  const overview = buildThreadsOverview([threadWithAtt], {
    activeAborts: new Map(),
    runningJobsByThread: new Map(),
    nowMs: 300,
    localHostId: 'local'
  })
  assert.equal(overview.threadSummaries.length, 1)
  assert.equal(overview.needsAnswerCount, 1)

  // Utility helpers
  assert.equal(isWorkbenchArtifactPath('.orca/state.json'), true)
  assert.equal(isWorkbenchArtifactPath('demo.superagent'), true)
  assert.equal(isWorkbenchArtifactPath('src/index.mjs'), false)
  assert.deepEqual(
    diffChangedFiles([{ path: 'a.js', status: 'M', mtimeMs: 100 }], [{ path: 'a.js', status: 'M', mtimeMs: 100 }, { path: 'b.js', status: 'A', mtimeMs: 200 }]),
    [{ status: 'A', path: 'b.js' }]
  )
  assert.deepEqual(mergeChangedFileLists([{ path: 'a.js', status: 'M' }], [{ path: 'a.js', status: 'A' }, { path: 'c.js', status: 'M' }]), [
    { status: 'M', path: 'a.js' },
    { status: 'M', path: 'c.js' }
  ])
  assert.equal(shellQuote("a'b"), "'a'\\''b'")
  assert.equal(detectVerifiedTestPass('ℹ pass 12\nℹ fail 0'), true)
  assert.equal(detectVerifiedTestPass('FAIL test/a.test.js'), false)

  const wt = resolveWorktreeInfo('path:/tmp/demo-wt', '', { worktrees: [] })
  assert.equal(wt.path, '/tmp/demo-wt')
})

// ---------------------------------------------------------------------------
// 4. Backwards-Compatibility & Modular Decomposition Regression Guard
// ---------------------------------------------------------------------------

test('v8.3 modular decomposition: supervisor-chat.mjs preserves 100% backwards-compatible re-exports and reduces line count by >= 900 lines', () => {
  const requiredLegacyExports = [
    'DEFAULT_THREADS_PATH',
    'MAX_TRANSPORT_SNAPSHOT_BYTES',
    'SUPERVISOR_BRAINS',
    'analyzeParallelBatchPlan',
    'buildInstantWorkspaceBrief',
    'buildWakeupJobExcerpt',
    'compactThreadsForDisk',
    'createSupervisorChatManager',
    'diffChangedFiles',
    'formatCleanWakeupWorkerLabel',
    'inferLegacyAnchorWorktree',
    'isConcreteWorktreeSelector',
    'isWorkbenchArtifactPath',
    'matchUserExplicitAgent',
    'mergeChangedFileLists',
    'resolveUnifiedWorkerDispatch',
    'slimSnapshotForTransport'
  ]
  for (const name of requiredLegacyExports) {
    assert.ok(name in supervisorChat, `missing backwards-compatible export: ${name}`)
    assert.notEqual(supervisorChat[name], undefined, `export ${name} must not be undefined`)
  }

  // Referential identity proves zero duplicated implementation inside supervisor-chat.mjs
  assert.equal(supervisorChat.MAX_TRANSPORT_SNAPSHOT_BYTES, MAX_TRANSPORT_SNAPSHOT_BYTES)
  assert.equal(supervisorChat.slimSnapshotForTransport, slimSnapshotForTransport)
  assert.equal(supervisorChat.DEFAULT_THREADS_PATH, DEFAULT_THREADS_PATH)
  assert.equal(supervisorChat.compactThreadsForDisk, compactThreadsForDisk)
  assert.equal(supervisorChat.formatCleanWakeupWorkerLabel, formatCleanWakeupWorkerLabel)
  assert.equal(supervisorChat.buildWakeupJobExcerpt, buildWakeupJobExcerpt)
  assert.equal(supervisorChat.isWorkbenchArtifactPath, isWorkbenchArtifactPath)
  assert.equal(supervisorChat.diffChangedFiles, diffChangedFiles)
  assert.equal(supervisorChat.mergeChangedFileLists, mergeChangedFileLists)
  assert.equal(supervisorChat.analyzeParallelBatchPlan, analyzeParallelBatchPlan)
  assert.equal(supervisorChat.resolveUnifiedWorkerDispatch, resolveUnifiedWorkerDispatch)
  assert.equal(supervisorChat.matchUserExplicitAgent, matchUserExplicitAgent)

  // Regression guard: supervisor-chat.mjs baseline was 5669 lines; must drop by >= 900 lines (<= 4769 lines)
  const BASELINE_LINES = 5669
  const MIN_REDUCTION = 900
  const supPath = path.join(WORKER_DIR, 'supervisor-chat.mjs')
  const supLines = fs.readFileSync(supPath, 'utf8').split('\n').length
  assert.ok(
    BASELINE_LINES - supLines >= MIN_REDUCTION,
    `Expected supervisor-chat.mjs to drop by >= ${MIN_REDUCTION} lines from ${BASELINE_LINES}, got ${supLines} (reduction: ${BASELINE_LINES - supLines})`
  )

  // Each extracted module must exist, hold real cohesive logic, and obey INV-MOD-1 (strict acyclicity)
  for (const modName of ['chat-ipc-transport.mjs', 'chat-thread-store.mjs', 'chat-routing-helpers.mjs']) {
    const modPath = path.join(WORKER_DIR, modName)
    assert.equal(fs.existsSync(modPath), true, `missing extracted module ${modName}`)
    const src = fs.readFileSync(modPath, 'utf8')
    const modLines = src.split('\n').length
    assert.ok(modLines >= 100, `expected ${modName} to be a real cohesive module (>= 100 lines), got ${modLines}`)
    assert.equal(
      /from\s+['"][^'"]*supervisor-chat\.mjs['"]/.test(src),
      false,
      `INV-MOD-1 violated: ${modName} must not import supervisor-chat.mjs`
    )
  }
})

// ---------------------------------------------------------------------------
// 5. Phase 2 Orca Worker RPC Integration (cliCapabilities, resolveSlash, runEddEval)
// ---------------------------------------------------------------------------

function makeMockOrcaForPhase2() {
  const handlers = new Map()
  const orca = {
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn)
        return { dispose: () => handlers.delete(name) }
      },
      post: () => {}
    },
    commands: { register: () => ({ dispose: () => {} }) },
    events: { on: () => ({ dispose: () => {} }) },
    hooks: { on: () => ({ dispose: () => {} }) },
    statusBar: { setItem: async () => {} },
    settings: { get: async () => true, onDidChange: () => ({ dispose: () => {} }) },
    host: {
      has: () => true,
      call: async (method) => {
        if (method === 'workspace.readContext') return { workspaceId: 'ws-p2', displayName: 'demo', branch: 'main' }
        if (method === 'workspace.list') return { workspaces: [] }
        if (method === 'agents.list') return { agents: [] }
        return { ok: true }
      }
    }
  }
  return { orca, handlers }
}

test('v8.3 Phase 2 RPC integration: supervisor.cliCapabilities, supervisor.resolveSlash, and supervisor.runEddEval (events + offline) work end-to-end', async () => {
  const tmpDir = makeTmpDir('conductor-v83-p2-')
  const threadsDir = path.join(tmpDir, 'threads')
  const { orca, handlers } = makeMockOrcaForPhase2()
  const rt = createWorkerRuntime(orca, {
    superAgentStorePath: path.join(tmpDir, 'missions.json'),
    supervisorThreadsPath: path.join(tmpDir, 'threads.json'),
    supervisorChatOptions: { threadsBaseDir: threadsDir },
    eddFetchImpl: async (_url, reqOpts) => {
      const body = JSON.parse(reqOpts?.body || '{}')
      if (body.questions?.safe_to_run) {
        return { ok: true, status: 200, json: async () => ({ model: body.model, answers: { safe_to_run: { type: 'noul', noul: 0.9 } } }) }
      }
      if (body.questions?.progress_status) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: body.model,
            answers: { progress_status: { type: 'choice', choice: 'advancing', confidence: 0.9, probabilities: { advancing: 0.9 } } }
          })
        }
      }
      if (body.questions?.grounded) {
        return { ok: true, status: 200, json: async () => ({ model: body.model, answers: { grounded: { type: 'noul', noul: 0.9 } } }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          answers: {
            worth_saving: { type: 'noul', noul: 0.9 },
            action: { type: 'choice', choice: 'add_new', confidence: 0.9, probabilities: { add_new: 0.9 } }
          }
        })
      }
    },
    disablePoller: true
  })

  try {
    await rt.start()
    assert.equal(handlers.has('supervisor.cliCapabilities'), true)
    assert.equal(handlers.has('supervisor.resolveSlash'), true)
    assert.equal(handlers.has('supervisor.runEddEval'), true)

    // 1. supervisor.cliCapabilities
    const caps = await handlers.get('supervisor.cliCapabilities')({})
    assert.equal(caps.ok, true)
    assert.ok(Array.isArray(caps.matrix?.commands) && caps.matrix.commands.includes('/review'))
    assert.ok(Array.isArray(caps.matrix?.vendors) && caps.matrix.vendors.length > 0)
    assert.ok(caps.catalog?.['/plan'])

    // 2. supervisor.resolveSlash — explicit native_slash (claude /review)
    const claudeReview = await handlers.get('supervisor.resolveSlash')({
      agentId: 'claude',
      text: '/review check auth middleware'
    })
    assert.equal(claudeReview.ok, true)
    assert.equal(claudeReview.mode, 'native_slash')
    assert.equal(claudeReview.command, '/review')
    assert.equal(claudeReview.agentId, 'claude')
    assert.ok(Array.isArray(claudeReview.cliArgs) && claudeReview.cliArgs.length > 0)

    // 2b. supervisor.resolveSlash — auto vendor selection from provided roster
    const autoPlan = await handlers.get('supervisor.resolveSlash')({
      agentId: 'auto',
      slashCommand: '/plan',
      args: 'modular architecture',
      roster: makeSampleRoster()
    })
    assert.equal(autoPlan.ok, true)
    assert.equal(autoPlan.autoSelected, true)
    assert.equal(autoPlan.agentId, 'claude')
    assert.equal(autoPlan.mode, 'native_slash')

    // 2c. supervisor.resolveSlash — fail-closed on non-headless cursor & shell injection
    const cursorHeadless = await handlers.get('supervisor.resolveSlash')({
      agentId: 'cursor',
      text: '/review auth',
      headless: true
    })
    assert.equal(cursorHeadless.ok, false)
    assert.equal(cursorHeadless.mode, 'unsupported')
    assert.ok(Array.isArray(cursorHeadless.fallbackVendors) && cursorHeadless.fallbackVendors.length > 0)

    const injected = await handlers.get('supervisor.resolveSlash')({
      agentId: 'claude',
      text: '/review;rm -rf /'
    })
    assert.equal(injected.ok, false)
    assert.equal(injected.mode, 'unsupported')

    // 3. supervisor.runEddEval — events mode against thread events.jsonl
    const created = await handlers.get('supervisor.newThread')({})
    const tid = created.thread.id
    appendThreadEvent(
      tid,
      {
        turnId: 'turn_p2_1',
        type: 'judge.guard',
        payload: { status: 'PASS', safeProb: 0.92, expected: 'PASS', latencyMs: 85 }
      },
      threadsDir
    )
    appendThreadEvent(
      tid,
      {
        turnId: 'turn_p2_1',
        type: 'judge.grounding',
        payload: { status: 'FAIL', groundedProb: 0.14, expected: 'FAIL', latencyMs: 110 }
      },
      threadsDir
    )
    const evEval = await handlers.get('supervisor.runEddEval')({ mode: 'events', threadId: tid })
    assert.equal(evEval.ok, true)
    assert.equal(evEval.mode, 'events')
    assert.equal(evEval.threadId, tid)
    assert.equal(evEval.metrics.total, 2)
    assert.equal(evEval.metrics.counts.PASS, 1)
    assert.equal(evEval.metrics.counts.FAIL, 1)
    assert.ok(evEval.calibration.guard)
    assert.ok(evEval.calibration.grounding)
    assert.match(evEval.markdown, /EDD Evaluation Scorecard/)

    // 4. supervisor.runEddEval — offline mode against v83-golden-harness.jsonl
    const offEval = await handlers.get('supervisor.runEddEval')({ mode: 'offline' })
    assert.equal(offEval.ok, true)
    assert.equal(offEval.mode, 'offline')
    assert.equal(offEval.sampleCount, 20)
    assert.equal(offEval.metrics.total, 20)
    assert.ok(offEval.calibration.guard)
    assert.match(offEval.markdown, /EDD Evaluation Scorecard/)

    // 5. supervisor.runEddEval — live mode preserves mode: 'live' & gateMode: 'shadow'
    const liveEval = await handlers.get('supervisor.runEddEval')({ mode: 'live', gateMode: 'shadow' })
    assert.equal(liveEval.ok, true)
    assert.equal(liveEval.mode, 'live')
    assert.equal(liveEval.gateMode, 'shadow')
    assert.equal(liveEval.metrics.total, 20)
    assert.match(liveEval.markdown, /Mode.*`live`/)
  } finally {
    await rt.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
