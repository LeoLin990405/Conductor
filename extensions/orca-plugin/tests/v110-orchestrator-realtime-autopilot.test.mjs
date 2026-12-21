/**
 * tests/v110-orchestrator-realtime-autopilot.test.mjs — Conductor v11.0 Orchestrator, Realtime Log/Trace,
 * Autopilot, End-of-Run Manifest, L4 DET-11/DET-12 & Blackboard/AOCI/PromptRefiner Integration Tests.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  auditThreadEvents,
  evaluateResponseGrounding,
  evaluateSupervisionProgress
} from '../worker/decision/index.mjs'
import {
  readSessionBlackboard
} from '../worker/knowledge/index.mjs'
import {
  analyzeParallelBatchPlan,
  appendThreadEvent,
  buildAsyncWakeupPromptAndFact,
  buildEndOfRunManifestBlock,
  buildFreehandSystemPrompt,
  collectGroundingFacts,
  createEventDrivenScheduler,
  createSupervisorChatManager,
  evaluateJobLiveness,
  extractReviewVerdict,
  extractStructuredTraceEvents,
  isDestructiveOrBlockingCommand,
  readStepDetailFromThreads,
  recoverOrphanedJobsFromEvents,
  resolveSubstantiveTaskGoal,
  runFreehandBash,
  validateDispatcherCommand
} from '../worker/orchestrator/index.mjs'
import { createWorkerRuntime } from '../worker/main.mjs'

function makeTmpDir(prefix = 'conductor-v110-orch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeFakeSuperAgent(repoPath, policyOverrides = {}) {
  return {
    getSnapshot: () => ({
      roster: [
        { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90, roles: ['implement', 'review', 'architect'] },
        { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, roles: ['implement', 'debug', 'research'] },
        { id: 'glm-53', label: 'GLM-5.3', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95, roles: ['research', 'implement', 'review'] }
      ],
      worktrees: [
        { id: 'wt_1', path: repoPath, folderName: path.basename(repoPath), displayName: 'DemoRepo · main', remoteRepoName: 'DemoRepo' }
      ],
      projects: [],
      policy: {
        confirmBeforeDispatch: 'off',
        learningMode: 'prefill',
        decisionBackend: 'local-bandit',
        decisionHarness: {
          contextReadiness: 'off',
          guard: 'off',
          supervision: 'shadow',
          grounding: 'off',
          memoryGate: 'off'
        },
        ...policyOverrides
      },
      circuitBreaker: { tripped: false }
    }),
    refreshEnvironment: async () => {},
    updateRoutingPolicy: async () => {},
    startAsyncBriefScheduler: () => {},
    stop: () => {}
  }
}

function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      try {
        const val = predicate()
        if (val) return resolve(val)
      } catch (err) {
        return reject(err)
      }
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('waitFor timed out'))
      }
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

// ── BUG-01 & BUG-03: Scratch write collisions + build isolation + queued liveness ────────

test('BUG-01a & BUG-03: analyzeParallelBatchPlan ignores read-only scratch refs and isolates --role research --mode build', () => {
  const w1 = {
    meta: { isWorker: true },
    pill: { key: 'fh_1_1' },
    act: {
      command:
        'sa-worker --agent auto --role implement --mode build --output-file "$SA_SCRATCH_DIR/p0_docs.md" "必读来源: $SA_SCRATCH_DIR/exec_plan_v1.md；完善文档契约"'
    }
  }
  const w2 = {
    meta: { isWorker: true },
    pill: { key: 'fh_1_2' },
    act: {
      command:
        'sa-worker --agent auto --role research --mode build --output-file "$SA_SCRATCH_DIR/p0_code_tests.md" "必读来源: /tmp/t/.conductor/threads/t1/scratch/exec_plan_v1.md；补齐红绿测试"'
    }
  }
  const plan = analyzeParallelBatchPlan([w1, w2])
  assert.equal(plan.conflictingFiles.size, 0, 'read-only prompt refs to exec_plan_v1.md must NOT trigger same_scratch_file collision')
  assert.equal(plan.repoBuildEntries.length, 2, '--role research --mode build MUST enter repoBuildEntries for worktree isolation')

  // True write collision via identical --output-file or shell redirection (`>` / `tee`) MUST still collide
  const c1 = {
    meta: { isWorker: true },
    pill: { key: 'c1' },
    act: { command: 'sa-worker --role research --mode plan "part A" > "$SA_SCRATCH_DIR/shared.md"' }
  }
  const c2 = {
    meta: { isWorker: true },
    pill: { key: 'c2' },
    act: { command: 'sa-worker --role research --mode plan "part B" | tee -a "$SA_SCRATCH_DIR/shared.md"' }
  }
  const planRedirect = analyzeParallelBatchPlan([c1, c2])
  assert.equal(planRedirect.conflictingFiles.has('shared.md'), true)
  assert.equal(planRedirect.conflictingFiles.get('shared.md').length, 2)
  assert.equal(planRedirect.repoBuildEntries.length, 0, '--mode plan remains read-only')
})

test('BUG-01b: evaluateJobLiveness & tickLiveness never stall queued/waitingLock jobs and reset cleanly on markJobSpawned', () => {
  const tmpDir = makeTmpDir()
  try {
    const activeJobs = new Map()
    const events = []
    const stalledWakeups = []
    const sched = createEventDrivenScheduler({
      activeJobs,
      threadsBaseDir: tmpDir,
      recordThreadEvent: (_tid, ev) => events.push(ev),
      onStallWakeup: (ev) => stalledWakeups.push(ev),
      stallThresholdMs: 5000,
      pollIntervalMs: 0,
      scratchProbeFn: () => ({ totalBytes: 0, maxMtimeMs: 0 })
    })

    const t0 = 1_000_000
    const queuedJob = {
      id: 'job_queued_1',
      threadId: 'th_q',
      turnId: 'm_1',
      pillKey: 'fh_1_2',
      status: 'running',
      phase: 'queued',
      waitingLock: true,
      startedAt: t0,
      pill: {
        key: 'fh_1_2',
        title: '排队任务',
        agentId: 'codex',
        vendor: 'openai',
        waitingLock: true,
        output: '',
        progressTail: '等待同文件写入队列释放…'
      },
      act: { command: 'sa-worker --agent codex "test"' },
      ws: { scratchDir: tmpDir },
      abortController: new AbortController()
    }
    activeJobs.set(queuedJob.id, queuedJob)
    sched.registerJob(queuedJob)

    // Direct evaluateJobLiveness check far past stallThresholdMs
    const directRes = evaluateJobLiveness({
      job: queuedJob,
      tracker: { lastAliveAt: t0, lastCpuSec: 0, lastOutSig: '0:', lastScratchBytes: 0, lastScratchMtimeMs: 0, stallEmitted: false },
      nowMs: t0 + 600_000,
      stallThresholdMs: 5000,
      scratchProbeFn: () => ({ totalBytes: 0, maxMtimeMs: 0 })
    })
    assert.equal(directRes.stalled, false)
    assert.equal(directRes.silentMs, 0)
    assert.equal(directRes.queued, true)

    // tickLiveness far past threshold while waitingLock === true must NOT emit job.stalled
    const stalled1 = sched.tickLiveness(t0 + 600_000)
    assert.equal(stalled1.length, 0)
    assert.equal(stalledWakeups.length, 0)
    assert.equal(queuedJob.status, 'running')
    assert.equal(events.some((e) => e.type === 'job.stalled'), false)

    // Once job exits lock and spawns, markJobSpawned resets clock cleanly
    const spawnAt = t0 + 610_000
    sched.markJobSpawned(queuedJob.id, spawnAt)
    assert.equal(queuedJob.waitingLock, false)
    assert.equal(queuedJob.phase, 'running')
    assert.equal(queuedJob.startedAt, spawnAt)

    // 2s after spawn -> still NOT stalled
    assert.equal(sched.tickLiveness(spawnAt + 2000).length, 0)
    // 6s after spawn with zero activity -> NOW stalls legitimately
    assert.equal(sched.tickLiveness(spawnAt + 6000).length, 1)
    assert.equal(events.some((e) => e.type === 'job.stalled'), true)
    sched.stop()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ── BUG-02b & BUG-11b: Realtime live log, trace parsing & failed step log persistence ────

test('BUG-02b: extractStructuredTraceEvents parses all live tool/action lines and filters 1-3 char spam', () => {
  const raw = [
    '[sa-worker] agent=glm-53 (GLM-5.3, vendor=zhipu, mode=build)',
    '[sa-worker] runtime: provider=zai, model=glm-5.3, source=cli-init',
    '[sa-worker] cooldown: zhipu cooled down for 180m',
    '[sa-worker] failover: glm-53 failed (quota) -> codex (Codex)',
    '[sa-worker:progress] a',
    '[sa-worker:progress] 2',
    '[sa-worker:progress] 区域',
    '[sa-worker:progress] 思考中: .',
    '[sa-worker:progress] ⚡ Bash: pytest -q tests/test_core.py',
    '[sa-worker:progress] 📖 Read: worker/orchestrator/scheduler.mjs',
    '[sa-worker:progress] ✏️ Edit: worker/orchestrator/chat-store.mjs',
    '[sa-worker:progress] 🔌 MCP memfw: search "blackboard"',
    '[sa-worker:progress] 调用 Bash: git status --short',
    '[sa-worker:progress] 调用工具 Read worker/main.mjs',
    '[sa-worker:progress] 执行命令: node --test tests/backend-architecture.test.mjs',
    'VERDICT: APPROVE'
  ].join('\n')

  const evs = extractStructuredTraceEvents(raw)
  const kinds = new Set(evs.map((e) => e.kind))
  assert.ok(kinds.has('meta'))
  assert.ok(kinds.has('warn'))
  assert.ok(kinds.has('bash'))
  assert.ok(kinds.has('read'))
  assert.ok(kinds.has('edit'))
  assert.ok(kinds.has('mcp'))
  assert.ok(kinds.has('verdict'))
  assert.equal(evs.some((e) => e.detail.length < 4), false, 'must filter out 1-3 char fragment spam')
  assert.equal(evs.some((e) => /思考中/.test(e.detail)), false, 'must filter out streaming thinking fragments')
  assert.ok(evs.some((e) => e.label === '厂商冷却'))
  assert.ok(evs.some((e) => e.label === '运行模型'))
})

test('BUG-02b: readStepDetailFromThreads reads live metaLogPath (120KB), strips progress prefix, and upgrades live traces', () => {
  const tmpDir = makeTmpDir()
  try {
    const metaPath = path.join(tmpDir, '.sa-meta-1-abc.log')
    fs.writeFileSync(
      metaPath,
      [
        '[sa-worker] agent=claude (Claude, vendor=anthropic, mode=build)',
        '[sa-worker:progress] 📖 Read: src/index.ts',
        '[sa-worker:progress] ✏️ Edit: src/index.ts',
        '[sa-worker:progress] ⚡ Bash: npm test',
        '[sa-worker:progress] 1'
      ].join('\n'),
      'utf8'
    )
    const threads = [
      {
        id: 'st_live',
        messages: [
          {
            id: 'm_1',
            role: 'assistant',
            delegations: [
              {
                key: 'fh_1',
                jobId: 'job_live_1',
                title: '实时流测试',
                status: 'working',
                output: '',
                logPath: null,
                metaLogPath: metaPath,
                progressTail: 'npm test',
                traceEvents: [{ kind: 'meta', label: '已派发', detail: 'agent=claude', ts: Date.now() }]
              }
            ]
          }
        ]
      }
    ]

    const detail = readStepDetailFromThreads(threads, { threadId: 'st_live', jobId: 'job_live_1' })
    assert.equal(detail.ok, true)
    assert.equal(detail.isLiveLog, true)
    assert.equal(detail.metaLogPath, metaPath)
    assert.doesNotMatch(detail.output, /\[sa-worker:progress\]/)
    assert.match(detail.output, /📖 Read: src\/index\.ts/)
    assert.match(detail.output, /⚡ Bash: npm test/)
    assert.ok(detail.traceEvents.length >= 4, `expected live recomputed traceEvents >= 4, got ${detail.traceEvents.length}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('BUG-02b & BUG-11b: runFreehandBash exposes metaLogPath immediately while running and persists step-*.log on failure', async () => {
  const tmpDir = makeTmpDir()
  try {
    let seenMetaFile = null
    let seenMetaInProgress = null
    let existedDuringRun = false

    const res = await runFreehandBash({
      command: 'echo "[sa-worker:progress] ⚡ Bash: running check" >> "$SA_WORKER_META_FILE"; echo "boom" >&2; exit 2',
      cwd: tmpDir,
      scratchDir: tmpDir,
      stepIndex: 7,
      turnTag: 'm_a_failtest',
      onMetaFile: (mf) => {
        seenMetaFile = mf
      },
      onProgress: ({ metaLogPath }) => {
        if (metaLogPath) {
          seenMetaInProgress = metaLogPath
          if (fs.existsSync(metaLogPath)) existedDuringRun = true
        }
      }
    })

    assert.ok(seenMetaFile, 'onMetaFile must be called immediately')
    assert.equal(seenMetaInProgress, seenMetaFile, 'onProgress must include metaLogPath')
    assert.equal(res.ok, false)
    assert.equal(res.exitCode, 2)
    assert.ok(res.logPath, 'failed short step MUST still persist step-*.log')
    assert.equal(fs.existsSync(res.logPath), true)
    const savedLog = fs.readFileSync(res.logPath, 'utf8')
    assert.match(savedLog, /boom/)
    assert.equal(existedDuringRun || savedLog.includes('running check'), true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ── BUG-06: async_wakeup grounding disk evidence + tightened timeout ─────────────────────

test('BUG-06: buildAsyncWakeupPromptAndFact & collectGroundingFacts read up to 8,000 chars from disk report', async () => {
  const tmpDir = makeTmpDir()
  try {
    const reportPath = path.join(tmpDir, 'p0_6_review.md')
    const headMarker = 'HEAD_ANCHOR_FILE: worker/orchestrator/scheduler.mjs:729'
    const tailMarker = 'TAIL_ANCHOR_CONCLUSION: ALL_42_TESTS_VERIFIED_PASS'
    const bigReport = `${headMarker}\n${'Line detail evidence.\n'.repeat(600)}\n${tailMarker}`
    fs.writeFileSync(reportPath, bigReport, 'utf8')

    const { wakeupFact } = buildAsyncWakeupPromptAndFact({
      job: {
        id: 'job_w1',
        status: 'done',
        pill: {
          title: 'P0-6 审阅',
          agentId: 'minimax-m3',
          agentLabel: 'MiniMax-M4',
          output: '短摘要',
          outputFilePath: reportPath,
          elapsedMs: 120000
        }
      },
      res: { exitCode: 0 }
    })

    assert.ok(wakeupFact.outputTail.length > 5400 && wakeupFact.outputTail.length <= 8020)
    assert.match(wakeupFact.outputTail, /HEAD_ANCHOR_FILE/)
    assert.match(wakeupFact.outputTail, /TAIL_ANCHOR_CONCLUSION/)

    // Even when _wakeupFact initially had a tiny stub outputTail, collectGroundingFacts enriches from disk!
    const facts = collectGroundingFacts({
      id: 'm_w1',
      isAsyncWakeup: true,
      _wakeupFact: {
        title: 'P0-6 审阅',
        status: 'done',
        exitCode: 0,
        outputFile: reportPath,
        outputTail: 'stub'
      },
      delegations: []
    })
    assert.equal(facts.length, 1)
    assert.match(facts[0].outputTail, /HEAD_ANCHOR_FILE/)
    assert.match(facts[0].outputTail, /TAIL_ANCHOR_CONCLUSION/)

    // Tightened timeout verification: slow endpoint aborts cleanly instead of hanging 10s
    const slowRes = await evaluateResponseGrounding({
      mode: 'shadow',
      policy: { decisionBackend: 'local-http', decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone' },
      executionFacts: facts,
      draftReply: 'P0-6 审阅已完成，验证了 42 个测试全部通过。',
      timeoutMs: 450,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          const keepAlive = setTimeout(() => reject(new Error('mock-fetch-timeout-not-aborted')), 5000)
          init.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(keepAlive)
              const e = new Error('aborted')
              e.name = 'AbortError'
              reject(e)
            },
            { once: true }
          )
        })
    })
    assert.equal(slowRes.status, 'ERROR')
    assert.equal(slowRes.error, 'timeout')
    assert.ok(slowRes.latencyMs < 2000)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ── BUG-07b: Chinese/English reviewVerdict parsing ───────────────────────────────────────

test('BUG-07b: extractReviewVerdict recognizes VERDICT, bold tokens, and Chinese 总体结论 headings', () => {
  assert.equal(extractReviewVerdict('Report body\nVERDICT: APPROVE'), 'approved')
  assert.equal(extractReviewVerdict('Report body\nVERDICT: CHANGES_REQUESTED'), 'changes_requested')
  assert.equal(extractReviewVerdict('Report body\nVERDICT: REJECT'), 'rejected')
  assert.equal(extractReviewVerdict('Final call: **REQUEST_CHANGES** due to race condition'), 'changes_requested')
  assert.equal(extractReviewVerdict('Final call: **APPROVE**'), 'approved')
  assert.equal(extractReviewVerdict('## 总体结论\n通过，代码结构清晰且测试完备。'), 'approved')
  assert.equal(extractReviewVerdict('## 总体结论\n需修改：存在并发竞态，请先补锁。'), 'changes_requested')
  assert.equal(extractReviewVerdict('总体结论：打回，违反核心架构约束。'), 'rejected')
  assert.equal(extractReviewVerdict('仅列举了目录结构。'), 'unknown')
})

// ── BUG-08: Dual-key recoverOrphanedJobsFromEvents + settled pill cross-check ───────────

test('BUG-08: recoverOrphanedJobsFromEvents matches dual keys and skips already-settled pills', () => {
  const tmpDir = makeTmpDir()
  try {
    const tid = 'th_dual'
    // Case 1: step.dispatched has NO jobId (indexed by turnId:pillKey), step.completed HAS jobId + pillKey
    appendThreadEvent(tid, { turnId: 'm_1', type: 'step.dispatched', payload: { role: 'worker', pillKey: 'fh_1', title: '任务1', agentId: 'claude' } }, tmpDir)
    appendThreadEvent(tid, { turnId: 'm_1', type: 'step.completed', payload: { role: 'worker', jobId: 'job_1', pillKey: 'fh_1' } }, tmpDir)

    // Case 2: step.dispatched HAS jobId, step.failed closes it
    appendThreadEvent(tid, { turnId: 'm_2', type: 'step.dispatched', payload: { role: 'worker', jobId: 'job_2', pillKey: 'fh_2', title: '任务2', agentId: 'codex' } }, tmpDir)
    appendThreadEvent(tid, { turnId: 'm_2', type: 'step.failed', payload: { role: 'worker', jobId: 'job_2', pillKey: 'fh_2' } }, tmpDir)

    // Case 3: step.dispatched has NO terminal event in events.jsonl, BUT pill in th.messages is already `done`
    appendThreadEvent(tid, { turnId: 'm_3', type: 'step.dispatched', payload: { role: 'worker', pillKey: 'fh_3', title: '已完成老任务', agentId: 'glm-53' } }, tmpDir)

    // Case 4: genuinely orphaned task (still unclosed in events.jsonl AND not settled in th.messages)
    appendThreadEvent(tid, { turnId: 'm_4', type: 'step.dispatched', payload: { role: 'worker', jobId: 'job_real_orphan', pillKey: 'fh_4', title: '真孤儿任务', agentId: 'claude' } }, tmpDir)

    const emitted = []
    const recovered = recoverOrphanedJobsFromEvents(
      [
        {
          id: tid,
          worktreePath: tmpDir,
          worktreeName: 'Repo',
          messages: [
            { id: 'm_3', role: 'assistant', delegations: [{ key: 'fh_3', status: 'done' }] },
            { id: 'm_4', role: 'assistant', delegations: [{ key: 'fh_4', jobId: 'job_real_orphan', status: 'cancelled', error: '插件重启中断' }] }
          ]
        }
      ],
      { threadsBaseDir: tmpDir, recordThreadEvent: (_t, ev) => emitted.push(ev) }
    )

    assert.equal(recovered[tid]?.length, 1, `expected only 1 true orphan, got ${JSON.stringify(recovered[tid])}`)
    assert.equal(recovered[tid][0].jobId, 'job_real_orphan')
    assert.equal(emitted.length, 1)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ── BUG-09: Read-only rg/grep/awk/sed on $SA_SCRATCH_DIR / $SA_MEMORY_FILE ──────────────

test('BUG-09: validateDispatcherCommand allows read-only rg/grep/awk/sed on scratch/memory and blocks escapes/mutations', () => {
  assert.equal(validateDispatcherCommand('rg -n "P0" "$SA_SCRATCH_DIR/exec_plan_v1.md"').ok, true)
  assert.equal(validateDispatcherCommand('grep -E "TODO" "$SA_MEMORY_FILE"').ok, true)
  assert.equal(validateDispatcherCommand('awk \'/^## /{print $0}\' "$SA_SCRATCH_DIR/exec_plan_v1.md"').ok, true)
  assert.equal(validateDispatcherCommand('sed -n \'1,40p\' "$SA_SCRATCH_DIR/exec_plan_v1.md"').ok, true)

  // Reject traversal, external paths, in-place sed, and awk redirection
  assert.equal(validateDispatcherCommand('rg -n "secret" "$SA_SCRATCH_DIR/../secret.md"').ok, false)
  assert.equal(validateDispatcherCommand('rg -n "foo" "$SA_SCRATCH_DIR/a.md" /etc/passwd').ok, false)
  assert.equal(validateDispatcherCommand('rg -n "foo" "$SA_SCRATCH_DIR/a.md" src/app.js').ok, false)
  assert.equal(validateDispatcherCommand('sed -i \'\' \'s/a/b/\' "$SA_SCRATCH_DIR/exec_plan_v1.md"').ok, false)
  assert.equal(validateDispatcherCommand('awk \'{print > "/tmp/leak.txt"}\' "$SA_SCRATCH_DIR/exec_plan_v1.md"').ok, false)
})

// ── BUG-10: L4 DET-11 & DET-12 audit checks ──────────────────────────────────────────────

test('BUG-10: auditThreadEvents detects DET-11 (unclosed turn / queued stall kill) and DET-12 (shadow breaker / unisolated build)', () => {
  const dirtyEvents = [
    // Unclosed turn t1 before new turn t2
    { seq: 1, turnId: 't1', type: 'turn.started', payload: { mode: 'new', userText: '执行任务一' } },
    { seq: 2, turnId: 't1', type: 'judge.guard', payload: { status: 'PASS', mode: 'shadow' } },
    { seq: 3, turnId: 't2', type: 'turn.started', payload: { mode: 'new', userText: '执行任务二' } },
    // Queued stall kill on fh_1_2 while fh_1_1 still running
    { seq: 4, turnId: 't2', type: 'step.serialized', payload: { reason: 'same_scratch_file', file: 'plan.md', pillKeys: ['fh_1_1', 'fh_1_2'] } },
    { seq: 5, turnId: 't2', type: 'job.stalled', payload: { jobId: 'j2', pillKey: 'fh_1_2', silentSec: 300 } },
    // Shadow supervision emitting blocking attention
    { seq: 6, turnId: 't2', type: 'judge.supervision', payload: { mode: 'shadow', status: 'FAIL', progressState: 'drifting', topProb: 0.86 } },
    { seq: 7, turnId: 't2', type: 'attention.asked', payload: { supervisionBreaker: true, breaker: true, question: '疑似偏航' } },
    // Parallel --mode build workers where fh_4_5 was NOT isolated
    { seq: 8, turnId: 't2', type: 'step.dispatched', payload: { step: 4, pillKey: 'fh_4_1', role: 'worker', agentId: 'claude', commandPreview: 'sa-worker --role implement --mode build "A"' } },
    { seq: 9, turnId: 't2', type: 'step.dispatched', payload: { step: 4, pillKey: 'fh_4_5', role: 'worker', agentId: 'doubao-21', commandPreview: 'sa-worker --role research --mode build "B"' } },
    { seq: 10, turnId: 't2', type: 'worktree.isolated', payload: { pillKey: 'fh_4_1', branchName: 'sa-iso-1' } },
    { seq: 11, turnId: 't2', type: 'turn.completed', payload: { status: 'done' } }
  ]

  const res = auditThreadEvents(dirtyEvents)
  assert.equal(res.verdict, 'FAIL')
  const det11 = res.findings.filter((f) => f.ruleId === 'DET-11')
  const det12 = res.findings.filter((f) => f.ruleId === 'DET-12')
  assert.equal(det11.length, 2, `expected 2 DET-11 findings, got ${JSON.stringify(det11)}`)
  assert.ok(det11.every((f) => f.code === 'unclosed_turn_or_queued_stall_kill'))
  assert.equal(det12.length, 2, `expected 2 DET-12 findings, got ${JSON.stringify(det12)}`)
  assert.ok(det12.every((f) => f.code === 'shadow_mode_blocking_attention_or_unisolated_build'))

  // Clean stream with turn.cancelled + isolated build workers + non-blocking shadow supervision -> PASS
  const cleanEvents = [
    { seq: 1, turnId: 't1', type: 'turn.started', payload: { mode: 'new', userText: '任务一' } },
    { seq: 2, turnId: 't1', type: 'turn.cancelled', payload: { status: 'cancelled' } },
    { seq: 3, turnId: 't2', type: 'turn.started', payload: { mode: 'new', userText: '任务二' } },
    { seq: 4, turnId: 't2', type: 'step.dispatched', payload: { step: 1, pillKey: 'fh_1_1', role: 'worker', agentId: 'claude', commandPreview: 'sa-worker --role implement --mode build "A"' } },
    { seq: 5, turnId: 't2', type: 'step.dispatched', payload: { step: 1, pillKey: 'fh_1_2', role: 'worker', agentId: 'codex', commandPreview: 'sa-worker --role research --mode build "B"' } },
    { seq: 6, turnId: 't2', type: 'worktree.isolated', payload: { pillKey: 'fh_1_1', branchName: 'sa-iso-1' } },
    { seq: 7, turnId: 't2', type: 'worktree.isolated', payload: { pillKey: 'fh_1_2', branchName: 'sa-iso-2' } },
    { seq: 8, turnId: 't2', type: 'judge.supervision', payload: { mode: 'shadow', status: 'FAIL', shouldEarlyBreak: false } },
    { seq: 9, turnId: 't2', type: 'turn.completed', payload: { status: 'done' } }
  ]
  const cleanRes = auditThreadEvents(cleanEvents)
  assert.equal(cleanRes.verdict, 'PASS', `expected PASS, got ${JSON.stringify(cleanRes.findings)}`)
})

// ── BUG-12 & Product Principles #1/#2: Shadow supervision, Autopilot, End-of-Run Manifest ─

test('BUG-12: evaluateSupervisionProgress suppresses drifting breaker on clean merged deliverable & resolves substantive goal', async () => {
  const supRes = await evaluateSupervisionProgress({
    mode: 'shadow',
    policy: { decisionBackend: 'local-http', decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone' },
    goal: '修复 P0-5 缺陷并验证红绿测试',
    recentRounds: [
      { round: 1, title: '调研 P0-5', status: 'done', exitCode: 0, summary: '定位到根因' },
      { round: 2, title: '修复 P0-5', status: 'done', exitCode: 0, worktreeMerged: true, changedFiles: ['M:src/p0.mjs'], summary: '已合入' }
    ],
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        answers: {
          progress_status: {
            type: 'choice',
            choice: 'drifting',
            confidence: 0.87,
            probabilities: { drifting: 0.87, advancing: 0.08, looping: 0.03, ready_for_verify: 0.02 }
          }
        }
      })
    })
  })
  assert.equal(supRes.shouldEarlyBreak, false)
  assert.equal(supRes.suppressedDriftingBreaker, true)
  assert.notEqual(supRes.status, 'FAIL')

  const goal = resolveSubstantiveTaskGoal({
    title: 'P0 缺陷治理',
    messages: [
      { role: 'user', content: '请排查 memfw 仓库的 P0-1 到 P0-6 全部缺陷并并行修复验证' },
      { role: 'assistant', content: '已拆解执行' },
      { role: 'user', content: '调整思路继续推进' },
      { role: 'user', content: '继续' }
    ]
  })
  assert.match(goal, /P0-1 到 P0-6/)
  assert.doesNotMatch(goal, /调整思路继续推进/)
})

test('Product Principle #1 & #2: Autopilot skips routine confirmations, blocks destructive cmds, emits End-of-Run Manifest, and wires Blackboard/AOCI/RPCs', async () => {
  const tmpDir = makeTmpDir()
  const repoDir = path.join(tmpDir, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'aoci.txt'), '# AOCI root\n', 'utf8')
  fs.writeFileSync(
    path.join(repoDir, 'aoci.code.txt'),
    'src/app.mjs[CORE]: F:App entrypoint | R:Boots server | A:Exports start() | S:start\n',
    'utf8'
  )

  assert.equal(isDestructiveOrBlockingCommand('sa-worker --role implement "git push --force origin main"'), true)
  assert.equal(isDestructiveOrBlockingCommand('sa-worker --role implement "修复单元测试"'), false)

  // Verify system prompt includes thin-dispatcher & shared blackboard instructions
  const sysPrompt = buildFreehandSystemPrompt({
    worktreeName: 'DemoRepo',
    worktreePath: repoDir,
    memoryFile: path.join(tmpDir, 'memory.md'),
    scratchDir: path.join(tmpDir, 'scratch')
  })
  assert.match(sysPrompt, /--role architect/i)
  assert.match(sysPrompt, /SA_BLACKBOARD_BRIEF_FILE/)

  // Verify buildEndOfRunManifestBlock
  const manifest = buildEndOfRunManifestBlock({
    messages: [
      { role: 'user', content: '并行完成两个模块' },
      {
        role: 'assistant',
        id: 'm_a1',
        delegations: [
          {
            key: 'fh_1_1',
            jobId: 'j1',
            role: 'worker',
            title: '模块 A',
            agentId: 'claude',
            agentLabel: 'Claude',
            modelUsed: 'sonnet',
            elapsedMs: 45_000,
            status: 'done',
            isolatedBranch: 'sa-iso-a',
            changedFiles: [{ status: 'M', path: 'src/a.mjs' }],
            reviewVerdict: 'approved'
          },
          {
            key: 'fh_1_2',
            jobId: 'j2',
            role: 'worker',
            title: '模块 B',
            agentId: 'codex',
            agentLabel: 'Codex',
            modelUsed: 'gpt-5.4',
            elapsedMs: 30_000,
            status: 'done',
            isolatedBranch: 'sa-iso-b',
            changedFiles: [{ status: 'A', path: 'src/b.mjs' }]
          }
        ]
      }
    ]
  })
  assert.match(manifest, /\[End-of-Run Full Manifest/)
  assert.match(manifest, /模块 A/)
  assert.match(manifest, /模块 B/)
  assert.match(manifest, /M:src\/a\.mjs/)
  assert.match(manifest, /A:src\/b\.mjs/)

  // Full supervisor-chat manager flow:
  // 1) confirmBeforeDispatch: 'always' + entryConfirmed: true -> MUST skip confirmation card and run directly!
  // 2) Worker receives blackboardBriefFile containing AOCI brief, and publishes finding onto session blackboard!
  // 3) cancelTurn emits `turn.cancelled`!
  const storePath = path.join(tmpDir, 'super-threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  let capturedBriefFile = ''
  let brainStep = 0
  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent: makeFakeSuperAgent(repoDir, { confirmBeforeDispatch: 'always' }),
    asyncWorkers: false,
    externalSyncIntervalMs: 0,
    fetchImpl: async () => {
      brainStep += 1
      const content =
        brainStep === 1
          ? JSON.stringify({
              action: 'bash',
              command: 'sa-worker --agent codex --role implement --mode build "修改 src/app.mjs 并验证"',
              label: '修改 app.mjs'
            })
          : JSON.stringify({ action: 'reply', content: '已完成修改并通过验证。' })
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content } }] })
      }
    },
    bashRunner: async (opts) => {
      capturedBriefFile = opts.blackboardBriefFile || ''
      return {
        ok: true,
        exitCode: 0,
        output: '[sa-worker] agent=codex (Codex, vendor=openai, mode=build)\nUpdated src/app.mjs cleanly.',
        logPath: null,
        elapsedMs: 1200
      }
    },
    diffStatReader: async () => ''
  })

  try {
    const sent = await mgr.sendMessage({
      text: '实现 app.mjs 的初始化逻辑',
      worktreeSelector: `path:${repoDir}`,
      entryConfirmed: true
    })
    assert.equal(sent.ok, true)

    await waitFor(() => {
      const snap = mgr.getSnapshot(sent.threadId)
      return snap.activeThread?.messages?.at(-1)?.status === 'done'
    })

    const snap = mgr.getSnapshot(sent.threadId)
    assert.ok(snap.activeThread.autopilotConfirmedAt, 'entryConfirmed must persist autopilotConfirmedAt on thread')
    assert.equal(snap.activeThread.messages.some((m) => m.status === 'awaiting_dispatch'), false, 'autopilot must skip mid-run confirmation')
    assert.ok(capturedBriefFile && fs.existsSync(capturedBriefFile), 'worker must receive .sa-blackboard-brief.md')
    const briefContent = fs.readFileSync(capturedBriefFile, 'utf8')
    assert.match(briefContent, /AOCI|aoci\.code\.txt|claim_lock/i)

    // Verify blackboard recorded resolved claim_lock + active finding
    const bb = readSessionBlackboard(sent.threadId, { baseDir: threadsBaseDir })
    assert.ok(bb.entries.some((e) => e.kind === 'finding'), 'worker completion must upsert finding onto session blackboard')
    assert.ok(bb.entries.some((e) => e.kind === 'claim_lock' && e.status === 'resolved'), 'claim_lock must be marked resolved after completion')

    // Verify cancelTurn emits `turn.cancelled`
    const th2 = mgr.makeNewThread({ worktreeSelector: `path:${repoDir}` })
    th2.messages.push({ id: 'm_cancel_1', role: 'assistant', status: 'thinking', content: '', delegations: [], createdAt: Date.now() })
    mgr.cancelTurn(th2.id)
    const evs2 = mgr.readEvents(th2.id)
    assert.ok(evs2.events.some((e) => e.type === 'turn.cancelled' && e.turnId === 'm_cancel_1'), 'cancelTurn must emit turn.cancelled')

    // Verify all 5 new RPC handlers via createWorkerRuntime
    const handlers = new Map()
    const fakeOrca = {
      panels: {
        handle: (name, fn) => {
          handlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => {}
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      statusBar: { setItem: async () => {} },
      settings: { get: async () => false },
      host: { has: () => false, call: async () => null }
    }
    const rt = createWorkerRuntime(fakeOrca, {
      supervisorThreadsPath: path.join(tmpDir, 'rt-threads.json'),
      disablePoller: true,
      controlSocketPath: false
    })
    await rt.start()
    try {
      for (const rpcName of [
        'supervisor.refinePrompt',
        'supervisor.commitPromptRefinement',
        'supervisor.getPersonalProfile',
        'supervisor.getBlackboard',
        'supervisor.getRepoCapabilities'
      ]) {
        assert.equal(handlers.has(rpcName), true, `missing RPC handler: ${rpcName}`)
      }
      const refRes = await handlers.get('supervisor.refinePrompt')({ rawText: '帮我修一下超时问题', worktreePath: repoDir })
      assert.equal(refRes.ok, true)
      assert.ok(refRes.draft?.expandedPrompt)
      assert.equal(refRes.meta?.hasAoci, true)

      const commitRes = await handlers.get('supervisor.commitPromptRefinement')({
        selectedDimensions: ['scope', 'tests'],
        tweakInstruction: '不要改动 public API 签名',
        action: 'confirm'
      })
      assert.equal(commitRes.ok, true)
      assert.ok(commitRes.profile && !commitRes.profile.profile, 'commitPromptRefinement must not double-nest profile')
      assert.ok(
        Array.isArray(commitRes.profile.recentTweaks) &&
          commitRes.profile.recentTweaks.some((t) => String(t?.text || t || '').includes('不要改动 public API 签名')),
        `expected profile.recentTweaks to record forwarded tweakInstruction, got ${JSON.stringify(commitRes.profile.recentTweaks)}`
      )

      const profRes = await handlers.get('supervisor.getPersonalProfile')({})
      assert.equal(profRes.ok, true)
      assert.ok(profRes.profile)

      const capsRes = await handlers.get('supervisor.getRepoCapabilities')({ worktreePath: repoDir })
      assert.equal(capsRes.ok, true)
      assert.equal(capsRes.capabilities?.hasAoci, true)

      const bbRes = await handlers.get('supervisor.getBlackboard')({})
      assert.equal(bbRes.ok, true)
      assert.ok(Array.isArray(bbRes.entries))
    } finally {
      await rt.stop()
    }
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
