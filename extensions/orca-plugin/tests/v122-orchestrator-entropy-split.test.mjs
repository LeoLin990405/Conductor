/**
 * tests/v122-orchestrator-entropy-split.test.mjs — Conductor v12.2 Orchestrator Entropy Split Verification
 *
 * Verifies the decomposition of the #2 and #3 `sa-entropy` hotspots in `worker/orchestrator/`:
 *   - `turn-executor.mjs` -> `turn-context-builder.mjs` + `turn-step-dispatcher.mjs`
 *   - `chat-store.mjs`    -> `event-log-store.mjs` + `step-log-reader.mjs`
 *
 * Checks:
 *   1. Line-count caps (<= 1450 on all 6 files, plus per-file targets)
 *   2. 100% referential identity (`===`) of direct ESM re-exports on `chat-store.mjs`,
 *      `turn-executor.mjs`, and `orchestrator/index.mjs`
 *   3. Zero circular imports via static DFS check across `worker/orchestrator/`
 *   4. Functional smoke tests for `event-log-store.mjs` (DET-06 dedup + cache invalidation)
 *      and `step-log-reader.mjs` (step detail, log search, scratch confinement & digest)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as chatStore from '../worker/orchestrator/chat-store.mjs'
import * as eventLogStore from '../worker/orchestrator/event-log-store.mjs'
import * as orchestratorBarrel from '../worker/orchestrator/index.mjs'
import * as stepLogReader from '../worker/orchestrator/step-log-reader.mjs'
import * as turnContextBuilder from '../worker/orchestrator/turn-context-builder.mjs'
import * as turnExecutor from '../worker/orchestrator/turn-executor.mjs'
import * as turnStepDispatcher from '../worker/orchestrator/turn-step-dispatcher.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ORCH_DIR = path.resolve(__dirname, '../worker/orchestrator')

const OWNED_FILES = [
  { name: 'turn-executor.mjs', cap: 1400 },
  { name: 'turn-context-builder.mjs', cap: 1200 },
  { name: 'turn-step-dispatcher.mjs', cap: 1400 },
  { name: 'chat-store.mjs', cap: 1250 },
  { name: 'event-log-store.mjs', cap: 700 },
  { name: 'step-log-reader.mjs', cap: 700 }
]

function makeTmpDir(prefix = 'cond-v122-orch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function countLines(filePath) {
  const src = fs.readFileSync(filePath, 'utf8')
  const trimmed = src.endsWith('\n') ? src.slice(0, -1) : src
  return trimmed.length === 0 ? 0 : trimmed.split('\n').length
}

// ---------------------------------------------------------------------------
// 1. Line-count caps (<= 1450 hard cap & per-module targets)
// ---------------------------------------------------------------------------

test('v12.2 entropy split: all 6 orchestrator files exist and stay strictly <= 1450 lines (and under targets)', () => {
  const HARD_CAP = 1450
  for (const { name, cap } of OWNED_FILES) {
    const full = path.join(ORCH_DIR, name)
    assert.equal(fs.existsSync(full), true, `missing expected module: ${name}`)
    const lines = countLines(full)
    assert.ok(lines >= 100, `expected ${name} to hold real cohesive logic (>= 100 lines), got ${lines}`)
    assert.ok(lines <= HARD_CAP, `sa-entropy hard cap violated: ${name} has ${lines} lines (max ${HARD_CAP})`)
    assert.ok(lines <= cap, `target line cap exceeded: ${name} has ${lines} lines (target <= ${cap})`)
  }
})

// ---------------------------------------------------------------------------
// 2. Referential identity (`===`) of all key re-exports
// ---------------------------------------------------------------------------

test('v12.2 entropy split: chat-store.mjs and turn-executor.mjs preserve 100% referential identity of direct re-exports', () => {
  // chat-store.mjs <-> event-log-store.mjs
  const eventLogSymbols = [
    'appendBrainTrace',
    'appendThreadEvent',
    'backfillThreadEventsIfNeeded',
    'buildEventCheckpointContext',
    'getThreadEventsPath',
    'invalidateThreadEventsCache',
    'makeWorkerRuntimeDedupKey',
    'normalizeFsPath',
    'readThreadEvents'
  ]
  for (const sym of eventLogSymbols) {
    assert.equal(typeof eventLogStore[sym], 'function', `event-log-store missing function ${sym}`)
    assert.strictEqual(chatStore[sym], eventLogStore[sym], `chat-store.${sym} must be === eventLogStore.${sym}`)
    assert.strictEqual(orchestratorBarrel[sym], eventLogStore[sym], `orchestrator/index.${sym} must be === eventLogStore.${sym}`)
  }

  // chat-store.mjs <-> step-log-reader.mjs
  const stepLogSymbols = [
    'deleteScratchArtifact',
    'inspectScratchDirectory',
    'listScratchArtifacts',
    'readScratchArtifact',
    'readStepDetailFromThreads',
    'searchStepLogsInThreads',
    'writeStepDigest'
  ]
  for (const sym of stepLogSymbols) {
    assert.equal(typeof stepLogReader[sym], 'function', `step-log-reader missing function ${sym}`)
    assert.strictEqual(chatStore[sym], stepLogReader[sym], `chat-store.${sym} must be === stepLogReader.${sym}`)
    assert.strictEqual(orchestratorBarrel[sym], stepLogReader[sym], `orchestrator/index.${sym} must be === stepLogReader.${sym}`)
  }

  // Core chat-store.mjs native exports remain intact
  for (const sym of [
    'DEFAULT_THREADS_PATH',
    'MAX_PERSISTED_THREADS',
    'MAX_PERSISTED_MSGS_PER_THREAD',
    'MAX_TRANSPORT_SNAPSHOT_BYTES',
    'toPureJson',
    'slimDelegationForTransport',
    'slimDispatchApprovalForTransport',
    'slimMessageForTransport',
    'slimSnapshotForTransport',
    'buildInstantWorkspaceBrief',
    'isConcreteWorktreeSelector',
    'inferLegacyAnchorWorktree',
    'isWorkbenchArtifactPath',
    'diffChangedFiles',
    'mergeChangedFileLists',
    'extractCleanThreadTitle',
    'formatCleanWakeupWorkerLabel',
    'buildWakeupJobExcerpt',
    'loadThreadsSync',
    'compactThreadsForDisk',
    'saveThreadsSync',
    'serializeJobSummary',
    'collectThreadJobsHistory',
    'syncThreadPinnedWorktree',
    'upsertMemoryLedgerEntry',
    'pruneOrphanThreadDirs'
  ]) {
    assert.notEqual(chatStore[sym], undefined, `chat-store missing legacy export: ${sym}`)
    assert.strictEqual(orchestratorBarrel[sym], chatStore[sym], `orchestrator/index.${sym} must match chat-store.${sym}`)
  }

  // turn-executor.mjs <-> turn-context-builder.mjs & turn-step-dispatcher.mjs
  assert.equal(typeof turnExecutor.createTurnExecutor, 'function')

  const contextBuilderSymbols = [
    'appendInitialMeterToLoopMessages',
    'assembleTurnContext',
    'buildTurnPrefixTelemetrySnapshot',
    'createTurnMeterUpdater',
    'createTurnPrefixTracker',
    'ensureThreadPrefixLedger',
    'forwardSecurityAuditEvents'
  ]
  for (const sym of contextBuilderSymbols) {
    assert.equal(typeof turnContextBuilder[sym], 'function', `turn-context-builder missing function ${sym}`)
    assert.strictEqual(turnExecutor[sym], turnContextBuilder[sym], `turn-executor.${sym} must be === turnContextBuilder.${sym}`)
  }

  const stepDispatcherSymbols = [
    'applySingleAuthorityBatchRewrites',
    'buildDispatchApprovalItems',
    'collectRecentThreadVendors',
    'createTurnStepDispatcher'
  ]
  for (const sym of stepDispatcherSymbols) {
    assert.equal(typeof turnStepDispatcher[sym], 'function', `turn-step-dispatcher missing function ${sym}`)
    assert.strictEqual(turnExecutor[sym], turnStepDispatcher[sym], `turn-executor.${sym} must be === turnStepDispatcher.${sym}`)
  }
})

// ---------------------------------------------------------------------------
// 3. Static DFS cycle check across worker/orchestrator/
// ---------------------------------------------------------------------------

test('v12.2 entropy split: zero circular imports across all 6 split files and entire worker/orchestrator/', () => {
  const allFiles = fs.readdirSync(ORCH_DIR).filter((f) => f.endsWith('.mjs'))
  const graph = new Map()
  const IMPORT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+\.mjs)['"]/g

  for (const f of allFiles) {
    const src = fs.readFileSync(path.join(ORCH_DIR, f), 'utf8')
    const deps = new Set()
    for (const m of src.matchAll(IMPORT_RE)) {
      deps.add(m[1].replace(/^\.\//, ''))
    }
    graph.set(f, [...deps])
  }

  const visited = new Set()
  const inStack = new Set()
  const cycles = []

  function dfs(node, trail) {
    visited.add(node)
    inStack.add(node)
    for (const dep of graph.get(node) || []) {
      if (inStack.has(dep)) {
        cycles.push([...trail, dep].join(' -> '))
      } else if (!visited.has(dep) && graph.has(dep)) {
        dfs(dep, [...trail, dep])
      }
    }
    inStack.delete(node)
  }

  for (const f of allFiles) {
    if (!visited.has(f)) dfs(f, [f])
  }

  assert.deepEqual(cycles, [], `Circular imports detected in worker/orchestrator/: ${cycles.join('; ')}`)
})

// ---------------------------------------------------------------------------
// 4. Functional smoke tests: event-log-store.mjs (DET-06 dedup + cache reset)
// ---------------------------------------------------------------------------

test('v12.2 event-log-store smoke: DET-06 lifecycle dedup, cache invalidation, and repo-scoped checkpoint', () => {
  const baseDir = makeTmpDir('cond-v122-evlog-')
  const threadId = 'st_v122_det06'
  const repoA = path.join(baseDir, 'repo-a')
  const scratchDir = path.join(baseDir, threadId, 'scratch')

  try {
    assert.equal(
      eventLogStore.makeWorkerRuntimeDedupKey('t1', { pillKey: 'p1', agentId: 'codex', modelUsed: 'gpt-5.4' }),
      't1|p1|codex|gpt-5.4'
    )

    const e1 = eventLogStore.appendThreadEvent(
      threadId,
      { turnId: 'turn_a', worktreePath: repoA, type: 'turn.started', payload: { mode: 'new' } },
      baseDir
    )
    assert.equal(e1?.seq, 1)

    // Duplicate turn.started for same turnId must be dropped by DET-06
    const eDupTurn = eventLogStore.appendThreadEvent(
      threadId,
      { turnId: 'turn_a', worktreePath: repoA, type: 'turn.started', payload: { mode: 'retry' } },
      baseDir
    )
    assert.equal(eDupTurn, null)

    // worker.runtime dedup for identical (turnId, pillKey, agentId, modelUsed)
    const rt1 = eventLogStore.appendThreadEvent(
      threadId,
      {
        turnId: 'turn_a',
        worktreePath: repoA,
        type: 'worker.runtime',
        payload: { pillKey: 'fh_1', agentId: 'claude', modelUsed: 'opus' }
      },
      baseDir
    )
    assert.equal(rt1?.seq, 2)

    const rtDup = eventLogStore.appendThreadEvent(
      threadId,
      {
        turnId: 'turn_a',
        worktreePath: repoA,
        type: 'worker.runtime',
        payload: { pillKey: 'fh_1', agentId: 'claude', modelUsed: 'opus' }
      },
      baseDir
    )
    assert.equal(rtDup, null)

    // Distinct model upgrade for same pill is permitted
    const rtUpgrade = eventLogStore.appendThreadEvent(
      threadId,
      {
        turnId: 'turn_a',
        worktreePath: repoA,
        type: 'worker.runtime',
        payload: { pillKey: 'fh_1', agentId: 'claude', modelUsed: 'claude-opus-4-6' }
      },
      baseDir
    )
    assert.equal(rtUpgrade?.seq, 3)

    // Step completed + scratch artifact appear in checkpoint
    eventLogStore.appendThreadEvent(
      threadId,
      {
        turnId: 'turn_a',
        worktreePath: repoA,
        type: 'step.completed',
        payload: { pillKey: 'fh_1', title: 'Audit modules', agentLabel: 'Claude', summary: 'Split verified' }
      },
      baseDir
    )
    fs.mkdirSync(scratchDir, { recursive: true })
    fs.writeFileSync(path.join(scratchDir, 'notes.md'), '# Notes\nAll good.\n', 'utf8')

    // Invalidate cache explicitly and verify fresh reload preserves DET-06 dedup from disk
    eventLogStore.invalidateThreadEventsCache(threadId, baseDir)
    const eDupAfterInvalidate = eventLogStore.appendThreadEvent(
      threadId,
      { turnId: 'turn_a', worktreePath: repoA, type: 'turn.started', payload: { mode: 'after_reset' } },
      baseDir
    )
    assert.equal(eDupAfterInvalidate, null)

    const { events, stats } = eventLogStore.readThreadEvents(threadId, { baseDir, limit: 20 })
    assert.equal(events.length, 4)
    assert.equal(stats.turns, 1)
    assert.equal(stats.completedSteps, 1)

    const cp = eventLogStore.buildEventCheckpointContext({
      threadId,
      worktreePath: repoA,
      scratchDir,
      baseDir
    })
    assert.equal(cp.completedCount, 1)
    assert.equal(cp.artifactCount, 1)
    assert.match(cp.block, /Audit modules/)
    assert.match(cp.block, /notes\.md/)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Functional smoke tests: step-log-reader.mjs
// ---------------------------------------------------------------------------

test('v12.2 step-log-reader smoke: step detail, full-text log search, scratch confinement & digest', async () => {
  const tmpDir = makeTmpDir('cond-v122-steplog-')
  const scratchDir = path.join(tmpDir, 'scratch')
  const outsideFile = path.join(tmpDir, 'outside-secret.txt')

  try {
    fs.mkdirSync(scratchDir, { recursive: true })
    fs.writeFileSync(outsideFile, 'DO_NOT_LEAK', 'utf8')
    const logPath = path.join(scratchDir, 'step-1.log')
    const metaLogPath = path.join(scratchDir, '.sa-meta-1.log')
    fs.writeFileSync(logPath, 'start\nv122-unique-needle-line\nfinish\n', 'utf8')
    fs.writeFileSync(metaLogPath, '[sa-worker:progress] Reading worker/orchestrator/chat-store.mjs\n', 'utf8')
    fs.writeFileSync(path.join(scratchDir, 'report.md'), '# Split Report\nClean split.\n', 'utf8')

    const digestPath = stepLogReader.writeStepDigest({
      scratchDir,
      turnId: 'm_a_12345',
      pillKey: 'fh_1',
      title: 'Split chat-store',
      agentLabel: 'Codex',
      modelUsed: 'gpt-5.4',
      output: `${'Important verification line.\n'.repeat(80)}`
    })
    assert.ok(digestPath && fs.existsSync(digestPath), 'expected writeStepDigest to emit markdown digest')

    const threads = [
      {
        id: 'th_step_1',
        title: 'Entropy Split Thread',
        messages: [
          {
            id: 'm_1',
            role: 'assistant',
            createdAt: Date.now(),
            delegations: [
              {
                key: 'fh_1',
                jobId: 'job_1',
                title: 'Split chat-store',
                role: 'worker',
                agentId: 'codex',
                status: 'done',
                output: 'short inline',
                logPath,
                digestPath
              },
              {
                key: 'fh_2',
                jobId: 'job_2',
                title: 'Live worker',
                role: 'worker',
                agentId: 'claude',
                status: 'working',
                output: '',
                metaLogPath
              }
            ]
          }
        ]
      }
    ]

    const detail = stepLogReader.readStepDetailFromThreads(threads, { threadId: 'th_step_1', pillKey: 'fh_1' })
    assert.equal(detail.ok, true)
    assert.match(detail.output, /v122-unique-needle-line/)
    assert.match(detail.digestContent, /Step Digest: Split chat-store/)

    const liveDetail = stepLogReader.readStepDetailFromThreads(threads, { threadId: 'th_step_1', pillKey: 'fh_2' })
    assert.equal(liveDetail.ok, true)
    assert.equal(liveDetail.isLiveLog, true)
    assert.match(liveDetail.output, /chat-store\.mjs/)

    const search = stepLogReader.searchStepLogsInThreads(threads, {
      query: 'v122-unique-needle-line',
      threadId: 'th_step_1'
    })
    assert.equal(search.ok, true)
    assert.equal(search.matches.length, 1)
    assert.equal(search.matches[0].source, 'log')

    const listed = await stepLogReader.inspectScratchDirectory(scratchDir)
    assert.equal(listed.ok, true)
    assert.ok(listed.items.some((it) => it.name === 'report.md'))
    assert.ok(!listed.items.some((it) => it.name.startsWith('.sa-meta-')))

    const readOk = stepLogReader.readScratchArtifact(scratchDir, 'report.md')
    assert.equal(readOk.ok, true)
    assert.equal(readOk.isMarkdown, true)
    assert.match(readOk.content, /Clean split/)

    // Path traversal must be rejected
    assert.equal(stepLogReader.readScratchArtifact(scratchDir, '../outside-secret.txt').ok, false)
    assert.equal((await stepLogReader.deleteScratchArtifact(scratchDir, '../outside-secret.txt')).ok, false)
    assert.equal(fs.existsSync(outsideFile), true)

    const delRes = await stepLogReader.deleteScratchArtifact(scratchDir, 'report.md')
    assert.equal(delRes.ok, true)
    assert.equal(fs.existsSync(path.join(scratchDir, 'report.md')), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
