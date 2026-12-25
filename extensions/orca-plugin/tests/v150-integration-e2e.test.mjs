/**
 * tests/v150-integration-e2e.test.mjs — Conductor v15.0.0 3FS Continuous Orchestrator E2E Tests
 *
 * Verifies end-to-end wiring across:
 *   - worker/orchestrator/index.mjs barrel re-exports
 *   - turn-context-builder.mjs (`prepareTurnMetaAndCraqContext` + `SA_CRAQ_MANIFEST_FILE` grounding)
 *   - turn-step-dispatcher.mjs (Chunk Budget Gate, `resolveNonCollidingOutputFile`, CRAQ File Leases + dirty fact)
 *   - async-job-plane.mjs (CQ completion harvesting + CRAQ `dirty -> committed` Tail promotion on APPROVE)
 *   - goal-autopilot.mjs (`evaluateGoalStopGuard` backed by Meta Backlog & acceptance oracles)
 *   - freehand-protocol.mjs (Chunk Budget + CRAQ manifest prompt budget <= 260 words)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../worker/index.mjs'
import * as orchestrator from '../worker/orchestrator/index.mjs'
import { createAsyncJobPlane } from '../worker/orchestrator/async-job-plane.mjs'
import { buildFreehandSystemPrompt } from '../worker/orchestrator/freehand-protocol.mjs'
import { evaluateGoalStopGuard, formatGoalLedgerContextBlock } from '../worker/orchestrator/goal-autopilot.mjs'
import { prepareTurnMetaAndCraqContext } from '../worker/orchestrator/turn-context-builder.mjs'
import { createTurnStepDispatcher } from '../worker/orchestrator/turn-step-dispatcher.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const SPEC_V150_PATH = path.join(PLUGIN_ROOT, 'docs', 'specs', 'SPEC-v150-3fs-continuous-orchestrator.md')

function makeTempScratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-v150-e2e-'))
  const scratchDir = path.join(root, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
  return { root, scratchDir }
}

test('v15.0.0 barrel exports & canonical SPEC-v150 contract', () => {
  assert.equal(fs.existsSync(SPEC_V150_PATH), true, 'SPEC-v150-3fs-continuous-orchestrator.md must exist')
  const specText = fs.readFileSync(SPEC_V150_PATH, 'utf8')
  assert.match(specText, /Meta Backlog Store/i)
  assert.match(specText, /Chunk Budget Gate/i)
  assert.match(specText, /CRAQ/i)
  assert.match(specText, /SQ\/CQ/i)

  const requiredSymbols = [
    'loadMetaBacklog',
    'saveMetaBacklog',
    'autoSeedGoalBacklog',
    'upsertChunksToBacklog',
    'transitionChunkState',
    'expireStaleLeases',
    'evaluateGoalTerminationContract',
    'formatMetaBacklogL0Summary',
    'planSubmissionBatch',
    'harvestCompletionBatch',
    'evaluateChunkBudget',
    'formatChunkBudgetRejectionMessage',
    'loadCraqContextStore',
    'saveCraqContextStore',
    'acquireFileLeases',
    'releaseFileLeases',
    'proposeDirtyFact',
    'commitFactTail',
    'detectContextDrift',
    'renderThreeTierContextManifest',
    'writeCraqManifestFile',
    'resolveNonCollidingOutputFile'
  ]
  for (const sym of requiredSymbols) {
    assert.equal(typeof orchestrator[sym], 'function', `worker/orchestrator/index.mjs missing ${sym}`)
    assert.equal(typeof backend.orchestrator[sym], 'function', `worker/index.mjs missing orchestrator.${sym}`)
  }

  const prompt = buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/tmp/Conductor',
    memoryFile: '/tmp/mem.md',
    scratchDir: '/tmp/scratch'
  })
  const wordCount = prompt.split(/\s+/).filter(Boolean).length
  assert.ok(wordCount <= 260, `buildFreehandSystemPrompt exceeded 260-word cap (${wordCount} words)`)
  assert.match(prompt, /Chunk Budget <=5 files, single phase/i)
  assert.match(prompt, /SA_CRAQ_MANIFEST_FILE/)
})

test('v15.0.0 turn-context-builder: skips trivial lookups, auto-seeds multi-step goals & injects SA_CRAQ_MANIFEST_FILE', async () => {
  const { root, scratchDir } = makeTempScratch()
  try {
    const events = []
    const recordThreadEvent = (tid, ev) => events.push({ tid, ...ev })
    const thread = { id: 'th_seed_1', title: 'Smoke', messages: [] }

    // 1. Trivial single-line read-only lookup must NOT seed Meta Backlog
    const trivial = await prepareTurnMetaAndCraqContext({
      thread,
      userText: '帮我查一下 git status 是什么意思？',
      scratchDir,
      recordThreadEvent
    })
    assert.equal(trivial.backlog, null)
    assert.equal(trivial.groundingBlock, '')
    assert.equal(fs.existsSync(path.join(scratchDir, 'meta-backlog.json')), false)

    // 2. Multi-step continuous engineering request auto-seeds Meta Backlog & writes craq-manifest.md
    const multiStepPrompt = [
      '请持续迭代完成端到端重构，直到 `npm test` 全部通过：',
      '1. 实现 src/parser.mjs 词法解析器',
      '2. 实现 src/evaluator.mjs 表达式求值器',
      '3. 跨厂商审查并补齐单测'
    ].join('\n')
    const seeded = await prepareTurnMetaAndCraqContext({
      thread,
      userText: multiStepPrompt,
      scratchDir,
      recordThreadEvent
    })
    assert.ok(seeded.backlog, 'Expected auto-seeded Meta Backlog')
    assert.equal(seeded.backlog.status, 'active')
    assert.equal(seeded.backlog.chunks.length, 3)
    assert.equal(seeded.backlog.oracles.length, 1)
    assert.equal(seeded.backlog.oracles[0].cmd, 'npm test')
    assert.ok(seeded.manifestPath.endsWith('craq-manifest.md'))
    assert.equal(fs.existsSync(seeded.manifestPath), true)
    assert.equal(thread._craqManifestPath, seeded.manifestPath)
    assert.match(seeded.groundingBlock, /SA_CRAQ_MANIFEST_FILE=/)
    assert.match(seeded.groundingBlock, /CRAQ 3-Tier Context Manifest/)
    assert.equal(events.some((e) => e.type === 'meta.backlog_seeded'), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v15.0.0 E2E: Auto-Seeded Goal -> SQ Refill -> Chunk Budget + Non-Colliding Output + File Leases -> CRAQ dirty->committed -> Continuous Goal Loop until Oracle Green', async () => {
  const { root, scratchDir } = makeTempScratch()
  const workDir = path.join(root, 'repo')
  fs.mkdirSync(workDir, { recursive: true })
  const memoryFile = path.join(root, 'memory.md')
  fs.writeFileSync(memoryFile, '', 'utf8')
  const now = Date.now()

  try {
    const events = []
    const recordThreadEvent = (tid, ev) => events.push({ tid, ...ev })
    const thread = {
      id: 'th_e2e_3fs',
      title: '3FS Continuous Delivery',
      autoContinueOnWakeup: true,
      worktreePath: workDir,
      worktreeName: 'demo-repo',
      messages: [
        {
          id: 'm_prev',
          role: 'assistant',
          delegations: [
            {
              key: 'fh_old',
              title: '旧阶段产出',
              role: 'worker',
              status: 'done',
              outputFilePath: path.join(scratchDir, 'slice-report.md'),
              output: '旧阶段已完成，未合并主分支'
            }
          ]
        }
      ]
    }
    fs.writeFileSync(path.join(scratchDir, 'slice-report.md'), 'old report\n', 'utf8')

    // Step 1: Auto-seed Goal Backlog with 2 dependent chunks + 1 acceptance oracle
    const seed = orchestrator.autoSeedGoalBacklog({
      thread,
      userText: '请持续迭代端到端重构并直到 `npm test` 全绿：\n1. 实现 src/a.mjs\n2. 实现 src/b.mjs',
      scratchDir,
      mainHead: 'aaaa111',
      nowMs: now,
      chunks: [
        {
          id: 'chunk-a',
          title: '实现 src/a.mjs',
          role: 'implement',
          mode: 'build',
          brief: 'Edit src/a.mjs only',
          targetFiles: ['src/a.mjs'],
          dependsOn: [],
          status: 'pending'
        },
        {
          id: 'chunk-b',
          title: '实现 src/b.mjs',
          role: 'implement',
          mode: 'build',
          brief: 'Edit src/b.mjs after chunk-a committed',
          targetFiles: ['src/b.mjs'],
          dependsOn: ['chunk-a'],
          status: 'pending'
        }
      ],
      oracles: [{ id: 'oracle-test', cmd: 'npm test', description: 'Unit test suite', status: 'pending' }]
    })
    assert.equal(seed.seeded, true)
    let backlog = seed.backlog

    // Step 2: Submission Queue selects ONLY chunk-a (chunk-b deferred by dependency)
    const sq1 = orchestrator.planSubmissionBatch({
      backlog,
      activeTasks: [],
      activeFileLeases: {},
      maxConcurrentWorkers: 4,
      fastLaneReserve: 1,
      nowMs: now
    })
    assert.deepEqual(sq1.toDispatch.map((c) => c.id), ['chunk-a'])
    assert.deepEqual(sq1.deferredByDeps.map((d) => d.chunkId), ['chunk-b'])

    // Lease chunk-a into Meta Backlog
    orchestrator.transitionChunkState(backlog, 'chunk-a', 'leased', {
      jobId: 'job_chunk_a',
      agentId: 'codex',
      nowMs: now
    })
    orchestrator.saveMetaBacklog(scratchDir, backlog, { nowMs: now })

    // Step 3: Dispatch via real turn-step-dispatcher -> verifies:
    //   (a) resolveNonCollidingOutputFile rewrites slice-report.md -> slice-report-r2.md
    //   (b) Chunk Budget Gate catches monolithic command (emits chunk.budget_advisory)
    //   (c) File Lease is acquired DURING execution and released in `finally`
    //   (d) Dirty CRAQ fact is proposed upon successful mutating worker completion
    let observedActiveLeaseDuringRun = null
    let observedCommand = ''
    const dispatcher = createTurnStepDispatcher({
      threadsBaseDir: root,
      superAgent: { getSnapshot: () => ({ roster: [], policy: { confirmBeforeDispatch: 'off', learningMode: 'prefill', decisionHarness: { guard: 'off', contextReadiness: 'off' } } }) },
      fetchImpl: async () => { throw new Error('unused') },
      bashRunner: async ({ command }) => {
        observedCommand = command
        const liveCraq = orchestrator.loadCraqContextStore(scratchDir)
        observedActiveLeaseDuringRun = orchestrator.listActiveFileLeases(liveCraq)
        return { ok: true, exitCode: 0, elapsedMs: 1200, output: 'Implemented src/a.mjs cleanly (5 tests passed)' }
      },
      memfwVaultRoot: '',
      experiencePath: path.join(root, 'exp.jsonl'),
      playbookPath: path.join(root, 'playbook.json'),
      decisionRunner: null,
      resolvePolicyForWorktree: (p) => p,
      recordInfraCooldown: () => {},
      getActiveInfraCooldowns: () => [],
      isThreadAsyncEnabled: () => false,
      isThreadAlive: () => true,
      recordThreadEvent,
      pendingDispatches: new Map(),
      addActiveExtender: () => {},
      removeActiveExtender: () => {},
      emitDelta: () => {},
      persistAndNotify: () => {},
      schedulePersist: () => {},
      getEventScheduler: () => ({}),
      spawnAsyncBackgroundJob: () => { throw new Error('sync test') }
    })

    const assistantMsg = { id: 'm_turn_1', role: 'assistant', delegations: [], status: 'thinking' }
    thread.messages.push(assistantMsg)
    const loopMessages = []
    await dispatcher.dispatchBashBatch({
      thread,
      userText: 'Implement chunk-a',
      assistantMsg,
      worktreeInfo: { path: workDir, displayName: 'demo-repo', folderName: 'demo-repo' },
      brainId: 'deepseek',
      targetHost: 'local',
      signal: new AbortController().signal,
      startedAt: now,
      ws: { dir: root, scratchDir, memoryFile, rosterFile: path.join(root, 'roster.json') },
      saSnap: { roster: [], policy: {} },
      roster: [],
      systemPrompt: '',
      recalledMemoryBlock: '',
      recalledMemoriesCount: 0,
      recalledMemFile: '',
      domainHarnessEffective: null,
      loopMessages,
      step: 1,
      maxSteps: 10,
      skipConfirmThisStep: true,
      bashActions: [
        {
          action: 'bash',
          label: '实现 chunk-a 并全量回归合并',
          command: "sa-worker --agent codex --role implement --mode build --output-file slice-report.md '修改 src/a.mjs 并跑全量测试 npm test 然后 git merge main'",
          timeoutSec: 300,
          _chunkId: 'chunk-a',
          _structuredSpec: { targetFiles: ['src/a.mjs'] }
        }
      ],
      turnState: { bashCalls: 0, workerCalls: 0, fleetCalls: 0, formatRetries: 0, lastRepeatFailSig: '', repeatFailCount: 0 },
      prefixTracker: { compactLoopAndTrackPrefix: () => {}, getTurnStats: () => ({}) },
      updateMeter: () => '[METER]'
    })

    // (a) Non-colliding output file rewrite happened!
    assert.match(observedCommand, /--output-file\s+slice-report-r2\.md/)
    assert.equal(assistantMsg.delegations[0].outputFilePath, path.join(scratchDir, 'slice-report-r2.md'))
    // (b) Chunk Budget advisory fired!
    assert.equal(assistantMsg.delegations[0].chunkBudgetSeverity, 'block')
    assert.equal(events.some((e) => e.type === 'chunk.budget_advisory'), true)
    // (c) Lease was held DURING execution and released AFTER execution!
    assert.ok(observedActiveLeaseDuringRun['src/a.mjs'], 'File lease must be held while worker runs')
    assert.equal(observedActiveLeaseDuringRun['src/a.mjs'].chunkId, 'chunk-a')
    const afterCraq = orchestrator.loadCraqContextStore(scratchDir)
    assert.deepEqual(orchestrator.listActiveFileLeases(afterCraq), {}, 'File lease must be released on exit')
    // (d) Dirty CRAQ fact proposed; hidden from implementer manifest, visible to reviewer manifest!
    assert.equal(afterCraq.facts.length, 1)
    assert.equal(afterCraq.facts[0].state, 'dirty')
    assert.equal(afterCraq.facts[0].chunkId, 'chunk-a')
    const implManifest = orchestrator.renderThreeTierContextManifest({ store: afterCraq, role: 'implement' })
    const revManifest = orchestrator.renderThreeTierContextManifest({ store: afterCraq, role: 'review' })
    assert.doesNotMatch(implManifest, /\[DIRTY pending-tail\]/)
    assert.match(revManifest, /\[DIRTY pending-tail\]/)

    // Step 4: Goal Stop Guard MUST block premature reply even if Brain emits GOAL_VERIFIED_COMPLETE
    // (because chunk-a is not committed, chunk-b is pending, and oracle-test is pending!)
    const premStop = evaluateGoalStopGuard({
      thread,
      policy: { autonomousDelivery: true },
      worktreePath: workDir,
      activeJobCount: 0,
      draftReply: '已完成，GOAL_VERIFIED_COMPLETE',
      gitSnapshot: { head: 'aaaa111', branch: 'main', dirtyCount: 0 },
      scratchDir,
      nowMs: now + 5000
    })
    assert.equal(premStop.shouldContinue, true, 'Must refuse premature GOAL_VERIFIED_COMPLETE while backlog/oracles remain')
    assert.match(premStop.continuationPrompt, /META_BACKLOG/)

    // Step 5: Simulate CQ harvest of chunk-a build -> moves to `verify`, then async-job-plane
    // settles an independent cross-vendor Review APPROVE -> CRAQ Tail promotes dirty -> committed (+1 epoch)
    // and CQ unlocks chunk-b (`sq_refill`)!
    backlog = orchestrator.loadMetaBacklog(scratchDir)
    const cqBuild = orchestrator.harvestCompletionBatch({
      backlog,
      completions: [{ chunkId: 'chunk-a', jobId: 'job_chunk_a', status: 'done', commitSha: 'bbbb222' }],
      nowMs: now + 10_000
    })
    assert.equal(backlog.chunks.find((c) => c.id === 'chunk-a').status, 'verify')
    assert.equal(cqBuild.action, 'wake_brain_oracle_verify')
    orchestrator.saveMetaBacklog(scratchDir, backlog, { nowMs: now + 10_000 })

    // Run real async-job-plane wakeup for review worker APPROVE
    let threadsRef = [thread]
    let capturedWakeupPrompt = ''
    let turnDoneResolve
    const turnDonePromise = new Promise((r) => { turnDoneResolve = r })
    const jobPlane = createAsyncJobPlane({
      getThreads: () => threadsRef,
      setThreads: (next) => { threadsRef = next },
      isStopped: () => false,
      getSnapshot: () => ({}),
      persistAndNotify: () => {},
      recordThreadEvent,
      superAgent: { getSnapshot: () => ({ roster: [], worktrees: [], policy: { autonomousDelivery: true, decisionHarness: { supervision: 'off' } } }) },
      resolvePolicyForWorktree: (p) => p,
      resolveWorktreeInfo: () => ({ path: workDir, displayName: 'demo-repo' }),
      isThreadAutoContinueEnabled: () => true,
      enqueueThreadBrainTurn: (_tid, fn) => { void fn() },
      getEventScheduler: () => ({}),
      getRunTurnInBackground: () => async (_th, prompt) => {
        capturedWakeupPrompt = prompt
        turnDoneResolve()
      },
      activeAborts: new Map(),
      activeJobs: new Map(),
      consecutiveWakeupsByThread: new Map(),
      consecutiveFailedWakeupsByThread: new Map(),
      DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS: 8,
      MAX_CONSECUTIVE_FAILED_WAKEUPS: 3,
      SUPERVISOR_BRAINS: [{ id: 'deepseek', label: 'DeepSeek' }],
      fetchImpl: async () => { throw new Error('unused') }
    })

    jobPlane.triggerAsyncJobWakeup(
      {
        id: 'job_review_a',
        threadId: thread.id,
        turnId: 'm_turn_2',
        status: 'done',
        worktreeInfo: { path: workDir, displayName: 'demo-repo' },
        ws: { scratchDir },
        act: { command: "sa-worker --agent claude --role review --mode plan 'Review chunk-a'", _chunkId: 'chunk-a' },
        pill: {
          key: 'fh_rev_a',
          title: '独立复核 chunk-a',
          workerRole: 'review',
          agentId: 'claude',
          agentLabel: 'Claude',
          reviewVerdict: 'approved',
          elapsedMs: 4000,
          output: 'VERDICT: APPROVE\nAll checks clean.'
        }
      },
      { ok: true, exitCode: 0, output: 'VERDICT: APPROVE' }
    )
    await turnDonePromise

    // Verify CRAQ Tail promoted dirty -> committed (+1 contextEpoch) and CQ unlocked chunk-b (`sq_refill`)
    const promotedCraq = orchestrator.loadCraqContextStore(scratchDir)
    assert.equal(promotedCraq.contextEpoch, 1)
    assert.equal(promotedCraq.facts[0].state, 'committed')
    assert.equal(promotedCraq.facts[0].verifiedBy, 'claude')
    assert.equal(events.some((e) => e.type === 'craq.tail_committed' && e.payload?.contextEpoch === 1), true)
    assert.equal(events.some((e) => e.type === 'sqcq.harvested' && e.payload?.action === 'sq_refill'), true)
    assert.match(capturedWakeupPrompt, /CRAQ Tail COMMITTED/)
    assert.match(capturedWakeupPrompt, /3FS CQ HARVEST.*action=sq_refill/)

    // Implementer manifest now contains the committed fact!
    const implManifestAfter = fs.readFileSync(path.join(scratchDir, 'craq-manifest.md'), 'utf8')
    assert.match(implManifestAfter, /\[COMMITTED e1\]/)

    // Step 6: SQ refills chunk-b, completes it, and verifies Goal Stop Guard STILL continues until oracle passes!
    backlog = orchestrator.loadMetaBacklog(scratchDir)
    const sq2 = orchestrator.planSubmissionBatch({ backlog, activeTasks: [], activeFileLeases: {}, nowMs: now + 20_000 })
    assert.deepEqual(sq2.toDispatch.map((c) => c.id), ['chunk-b'])
    orchestrator.transitionChunkState(backlog, 'chunk-b', 'leased', { jobId: 'job_chunk_b', agentId: 'codex', nowMs: now + 20_000 })
    orchestrator.transitionChunkState(backlog, 'chunk-b', 'done', { commitSha: 'cccc333', nowMs: now + 25_000 })
    orchestrator.saveMetaBacklog(scratchDir, backlog, { nowMs: now + 25_000 })

    // Still pending oracle-test -> Goal Stop Guard MUST continue!
    const waitOracleStop = evaluateGoalStopGuard({
      thread,
      policy: { autonomousDelivery: true },
      worktreePath: workDir,
      activeJobCount: 0,
      draftReply: 'chunk-a 和 chunk-b 代码都改完了，GOAL_VERIFIED_COMPLETE',
      gitSnapshot: { head: 'cccc333', branch: 'main', dirtyCount: 0 },
      scratchDir,
      nowMs: now + 26_000
    })
    assert.equal(waitOracleStop.shouldContinue, true, 'Must NOT stop while oracle-test is still pending')
    assert.equal(waitOracleStop.metaContract.reason, 'oracles_not_passed')
    assert.match(formatGoalLedgerContextBlock(thread, { scratchDir }), /META_BACKLOG/)

    // Step 7: Mark acceptance oracle pass -> Goal Stop Guard allows clean completion!
    backlog = orchestrator.loadMetaBacklog(scratchDir)
    const cqFinal = orchestrator.harvestCompletionBatch({
      backlog,
      completions: [{ oracles: [{ id: 'oracle-test', status: 'pass' }] }],
      nowMs: now + 30_000
    })
    assert.equal(cqFinal.action, 'goal_complete')
    orchestrator.saveMetaBacklog(scratchDir, backlog, { nowMs: now + 30_000 })

    // Reset backlog status to active momentarily to prove evaluateGoalStopGuard flips it to completed on GOAL_VERIFIED_COMPLETE
    backlog.status = 'active'
    orchestrator.saveMetaBacklog(scratchDir, backlog, { nowMs: now + 31_000 })

    const finalStop = evaluateGoalStopGuard({
      thread,
      policy: { autonomousDelivery: true },
      worktreePath: workDir,
      activeJobCount: 0,
      draftReply: '所有切片已合入且 `npm test` 全部通过，GOAL_VERIFIED_COMPLETE',
      gitSnapshot: { head: 'cccc333', branch: 'main', dirtyCount: 0 },
      scratchDir,
      nowMs: now + 32_000
    })
    assert.equal(finalStop.shouldContinue, false)
    assert.equal(finalStop.reason, 'goal_verified_complete')
    assert.equal(orchestrator.loadMetaBacklog(scratchDir).status, 'completed')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
