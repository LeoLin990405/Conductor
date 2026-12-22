/**
 * tests/v124-event-index-live-blackboard.test.mjs — Conductor v12.4.0 Lane 3 Verification
 *
 * Covers:
 *   1. Pure-Node Incremental Read-Only Cross-Thread Event Index (`event-index-store.mjs`):
 *      - Multi-thread incremental cache (first build, warm cache hit, single-thread append,
 *        deleted thread pruning, corrupt `.event-index.json` auto-rebuild without modifying `events.jsonl`)
 *      - Filtering by `types`, `worktreePath`, `repoQuery`, `agentId`, `threadId`, `sinceTs`, `untilTs`
 *      - Aggregate `stats` accuracy (`byType`, `byRepo`, `byAgent`, `failedSteps`, `stalledJobs`,
 *        `idlePollingEvents`, `securityBlocks`)
 *      - Secret redaction in `title` and `errorPreview`
 *      - Traversal safety: symlink thread directories, dotdirs, and symlink `events.jsonl` skipped safely
 *      - Read-only `threadsBaseDir` fail-open behavior
 *   2. Read-Only CLI `bin/sa-events` E2E (`--json`, `--type`, `--since-hours`, `--stats`, `--no-persist`,
 *      invalid `--limit` & `--since-hours` exit code 2)
 *   3. Typed Panel RPC `supervisor.queryEventIndex` + `supervisor-chat.mjs` + `supervisorApi.ts` 1:1 parity
 *   4. Mid-Run Cross-Worktree Blackboard Collaboration:
 *      - `bin/sa-mem board-put --worktree ... --scope repo|thread_global` (+ `SA_WORKTREE_PATH` default
 *        and invalid `--scope` rejection exit code 2)
 *      - `bin/sa-mem board-list --worktree ...` & `board-brief --worktree ...` strict two-repo isolation
 *      - `prepareWorkerBlackboardContext` mid-run `[Mid-Run Blackboard Sync]` concise guidance (`<= 280` chars)
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as backend from '../worker/index.mjs'
import {
  getBlackboardPath,
  readSessionBlackboard,
  releaseClaimLock,
  upsertBlackboardEntry,
  withBlackboardLock
} from '../worker/knowledge/index.mjs'
import {
  ALLOWED_INDEXED_EVENT_FIELDS,
  DEFAULT_EVENT_INDEX_MAX_LINE_BYTES,
  DEFAULT_MAX_READ_BYTES_PER_THREAD,
  EVENT_INDEX_FILENAME,
  EVENT_INDEX_VERSION,
  appendThreadEvent,
  createSupervisorChatManager,
  getCrossThreadEventIndexPath,
  invalidateThreadEventsCache,
  isValidCachedEventRecord,
  queryCrossThreadEvents,
  queryCrossThreadEventsAsync,
  readBoundedTailLines,
  refreshCrossThreadEventIndex,
  refreshCrossThreadEventIndexAsync,
  registerPanelHandlers
} from '../worker/orchestrator/index.mjs'
import {
  buildMidRunBlackboardSyncBlock,
  prepareWorkerBlackboardContext
} from '../worker/orchestrator/wakeup-supervision.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const SA_EVENTS_BIN = path.join(PLUGIN_ROOT, 'bin', 'sa-events')
const SA_MEM_BIN = path.join(PLUGIN_ROOT, 'bin', 'sa-mem')

function makeTempDir(prefix = 'cond-v124-l3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function buildSyntheticSecrets() {
  return {
    apiKey: ['sk', 'live', '7f8e9d0c1b2a3f4e5d6c'].join('_'),
    bearer: ['tok', 'v124', 'abcdef0123456789'].join('_'),
    ghTok: ['ghp', 'XyZ1234567890AbCdEfGhI'].join('_')
  }
}

function seedMultiThreadFixture(threadsBaseDir, baseTs) {
  const repoA = path.join(threadsBaseDir, '_repos', 'repo-alpha')
  const repoB = path.join(threadsBaseDir, '_repos', 'repo-beta')
  const { apiKey, bearer, ghTok } = buildSyntheticSecrets()

  // Thread 1 (repo-alpha): step.failed (with synthetic secrets), job.stalled, step.completed
  appendThreadEvent(
    'th_alpha_1',
    {
      ts: baseTs - 3 * 3600 * 1000,
      turnId: 'turn_1',
      worktreePath: repoA,
      worktreeName: 'repo-alpha',
      type: 'step.failed',
      payload: {
        pillKey: 'p_auth',
        title: `Verify auth with key=${apiKey}`,
        agentId: 'codex',
        vendor: 'openai',
        status: 'failed',
        error: `401 Unauthorized Authorization: Bearer ${bearer} token=${ghTok}`,
        elapsedMs: 4100
      }
    },
    threadsBaseDir
  )
  appendThreadEvent(
    'th_alpha_1',
    {
      ts: baseTs - 2 * 3600 * 1000,
      turnId: 'turn_1',
      worktreePath: repoA,
      worktreeName: 'repo-alpha',
      type: 'job.stalled',
      payload: {
        pillKey: 'p_build',
        title: 'Compile alpha bundle',
        agentId: 'claude',
        vendor: 'anthropic',
        reason: 'No stdout for 300s'
      }
    },
    threadsBaseDir
  )
  appendThreadEvent(
    'th_alpha_1',
    {
      ts: baseTs - 30 * 60 * 1000,
      turnId: 'turn_2',
      worktreePath: repoA,
      worktreeName: 'repo-alpha',
      type: 'step.completed',
      payload: {
        pillKey: 'p_auth',
        title: 'Verify auth retry',
        agentId: 'codex',
        vendor: 'openai',
        status: 'done',
        elapsedMs: 2200
      }
    },
    threadsBaseDir
  )

  // Thread 2 (repo-beta): job.idle_polling_detected, security.skill_blocked
  appendThreadEvent(
    'th_beta_2',
    {
      ts: baseTs - 90 * 60 * 1000,
      turnId: 'turn_b1',
      worktreePath: repoB,
      worktreeName: 'repo-beta',
      type: 'job.idle_polling_detected',
      payload: {
        pillKey: 'p_poll',
        title: 'Monitor beta deploy',
        agentId: 'gemini',
        vendor: 'google',
        reason: 'Repeated sleep 5 status poll'
      }
    },
    threadsBaseDir
  )
  appendThreadEvent(
    'th_beta_2',
    {
      ts: baseTs - 20 * 60 * 1000,
      turnId: 'turn_b2',
      worktreePath: repoB,
      worktreeName: 'repo-beta',
      type: 'security.skill_blocked',
      payload: {
        skillName: 'untrusted-pack',
        agentId: 'claude',
        verdict: 'BLOCK',
        reason: 'Detected prompt injection pattern'
      }
    },
    threadsBaseDir
  )

  // Thread 3 (repo-beta, older): step.failed + malformed line appended to verify resilient parsing
  appendThreadEvent(
    'th_beta_3',
    {
      ts: baseTs - 48 * 3600 * 1000,
      turnId: 'turn_b3',
      worktreePath: repoB,
      worktreeName: 'repo-beta',
      type: 'step.failed',
      payload: {
        pillKey: 'p_lint',
        title: 'Run beta lint',
        agentId: 'codex',
        vendor: 'openai',
        status: 'failed',
        error: 'ESLint syntax error',
        elapsedMs: 1200
      }
    },
    threadsBaseDir
  )
  fs.appendFileSync(path.join(threadsBaseDir, 'th_beta_3', 'events.jsonl'), '{corrupt json line\n', 'utf8')

  return { repoA, repoB, secrets: { apiKey, bearer, ghTok } }
}

// ---------------------------------------------------------------------------
// 1. Incremental Cross-Thread Event Index: Cache, Rebuild, Prune & Corruption Recovery
// ---------------------------------------------------------------------------

test('event-index-store: incremental cache hit, single-thread append rebuild, deleted thread pruning & corrupt index recovery', () => {
  const baseDir = makeTempDir('v124-idx-inc-')
  const now = Date.now()
  try {
    const { repoA, repoB, secrets } = seedMultiThreadFixture(baseDir, now)

    // First call: rebuilds all 3 threads and writes 0600 `.event-index.json`
    const first = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(first.ok, true)
    assert.equal(first.threadsScanned, 3)
    assert.equal(first.threadsRebuilt, 3)
    assert.equal(first.totalMatched, 6)
    assert.equal(first.indexPath, getCrossThreadEventIndexPath(baseDir))
    assert.ok(first.indexPath.endsWith(EVENT_INDEX_FILENAME))
    assert.equal(fs.existsSync(first.indexPath), true)
    assert.equal(fs.statSync(first.indexPath).mode & 0o777, 0o600, '.event-index.json must be private 0600')

    // Verify newest-first ordering
    for (let i = 1; i < first.events.length; i += 1) {
      assert.ok(first.events[i - 1].ts >= first.events[i].ts, 'events must be sorted newest-first')
    }

    // Verify secrets were redacted in both in-memory query output AND persisted `.event-index.json`
    const serializedRes = JSON.stringify(first)
    const serializedDisk = fs.readFileSync(first.indexPath, 'utf8')
    for (const secretVal of Object.values(secrets)) {
      assert.equal(serializedRes.includes(secretVal), false, 'raw secret must not appear in query result')
      assert.equal(serializedDisk.includes(secretVal), false, 'raw secret must not be persisted in .event-index.json')
    }
    assert.match(serializedDisk, /REDACTED/)

    // Second call with unchanged files: 0 rebuilds (warm cache hit)
    const second = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(second.threadsScanned, 3)
    assert.equal(second.threadsRebuilt, 0, 'unchanged threads must reuse cache with zero re-parse')
    assert.equal(second.totalMatched, 6)

    // Append 1 event to thread 2 -> rebuilds ONLY thread 2 (`threadsRebuilt === 1`)
    appendThreadEvent(
      'th_beta_2',
      {
        ts: now - 5 * 60 * 1000,
        turnId: 'turn_b2_new',
        worktreePath: repoB,
        worktreeName: 'repo-beta',
        type: 'step.failed',
        payload: {
          pillKey: 'p_e2e',
          title: 'Run beta E2E',
          agentId: 'gemini',
          vendor: 'google',
          status: 'failed',
          error: 'Timeout waiting for port',
          elapsedMs: 9500
        }
      },
      baseDir
    )
    const third = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(third.threadsScanned, 3)
    assert.equal(third.threadsRebuilt, 1, 'appending to 1 thread must rebuild ONLY that 1 thread')
    assert.equal(third.totalMatched, 7)

    // Delete thread 3 -> prunes cleanly from index
    fs.rmSync(path.join(baseDir, 'th_beta_3'), { recursive: true, force: true })
    const fourth = refreshCrossThreadEventIndex({ threadsBaseDir: baseDir })
    assert.equal(fourth.threadsScanned, 2)
    assert.equal(fourth.threadsRebuilt, 0)
    assert.equal(fourth.prunedThreads, 1)
    assert.equal(fourth.persisted, true)
    const diskAfterPrune = JSON.parse(fs.readFileSync(first.indexPath, 'utf8'))
    assert.equal(diskAfterPrune.version, EVENT_INDEX_VERSION)
    assert.equal(Object.prototype.hasOwnProperty.call(diskAfterPrune.threads, 'th_beta_3'), false)

    // Corrupt `.event-index.json` -> silently rebuilds cleanly without throwing or modifying `events.jsonl`
    const alphaLogPath = path.join(baseDir, 'th_alpha_1', 'events.jsonl')
    const alphaRawBefore = fs.readFileSync(alphaLogPath, 'utf8')
    fs.writeFileSync(first.indexPath, '{corrupted index JSON!!!', 'utf8')

    const recovered = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(recovered.ok, true)
    assert.equal(recovered.threadsScanned, 2)
    assert.equal(recovered.threadsRebuilt, 2)
    assert.equal(recovered.totalMatched, 6)
    assert.equal(fs.readFileSync(alphaLogPath, 'utf8'), alphaRawBefore, 'rebuild must NEVER modify events.jsonl')

    // Subsequent call after recovery hits cache cleanly again
    const warmAgain = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(warmAgain.threadsRebuilt, 0)
    assert.equal(warmAgain.stats.byRepo['repo-alpha'], 3)
    assert.equal(warmAgain.stats.byRepo['repo-beta'], 3)
    assert.ok(repoA && repoB)
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. Filtering & Aggregate Stats + Symlink / Dotdir Traversal Safety
// ---------------------------------------------------------------------------

test('event-index-store: filtering (types, worktreePath, repoQuery, agentId, threadId, sinceTs/untilTs), stats accuracy & symlink safety', () => {
  const baseDir = makeTempDir('v124-idx-filter-')
  const outsideDir = makeTempDir('v124-idx-outside-')
  const now = Date.now()
  try {
    const { repoA, repoB } = seedMultiThreadFixture(baseDir, now)

    // Plant traversal traps: symlink thread dir, hidden dotdir, symlink events.jsonl
    const outsideEvents = path.join(outsideDir, 'events.jsonl')
    fs.writeFileSync(
      outsideEvents,
      `${JSON.stringify({ seq: 1, ts: now, threadId: 'evil_symlink', type: 'step.failed', payload: { title: 'SYMLINK_ESCAPE_CANARY' } })}\n`,
      'utf8'
    )
    fs.symlinkSync(outsideDir, path.join(baseDir, 'th_symlink_trap'))

    const hiddenDir = path.join(baseDir, '.hidden_thread')
    fs.mkdirSync(hiddenDir, { recursive: true })
    fs.writeFileSync(
      path.join(hiddenDir, 'events.jsonl'),
      `${JSON.stringify({ seq: 1, ts: now, threadId: '.hidden_thread', type: 'step.failed', payload: { title: 'HIDDEN_CANARY' } })}\n`,
      'utf8'
    )

    const symFileThread = path.join(baseDir, 'th_symfile_trap')
    fs.mkdirSync(symFileThread, { recursive: true })
    fs.symlinkSync(outsideEvents, path.join(symFileThread, 'events.jsonl'))

    // Full query must skip all 3 traps
    const all = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(all.threadsScanned, 3, 'symlink & hidden dirs must be skipped')
    assert.equal(all.totalMatched, 6)
    const allStr = JSON.stringify(all)
    assert.equal(allStr.includes('SYMLINK_ESCAPE_CANARY'), false)
    assert.equal(allStr.includes('HIDDEN_CANARY'), false)

    // Aggregate stats accuracy on unfiltered set
    assert.equal(all.stats.failedSteps, 2)
    assert.equal(all.stats.stalledJobs, 1)
    assert.equal(all.stats.idlePollingEvents, 1)
    assert.equal(all.stats.securityBlocks, 1)
    assert.equal(all.stats.byType['step.failed'], 2)
    assert.equal(all.stats.byType['job.stalled'], 1)
    assert.equal(all.stats.byType['job.idle_polling_detected'], 1)
    assert.equal(all.stats.byType['security.skill_blocked'], 1)
    assert.equal(all.stats.byType['step.completed'], 1)
    assert.equal(all.stats.byRepo['repo-alpha'], 3)
    assert.equal(all.stats.byRepo['repo-beta'], 3)
    assert.equal(all.stats.byAgent.codex, 3)
    assert.equal(all.stats.byAgent.claude, 2)
    assert.equal(all.stats.byAgent.gemini, 1)

    // Filter by types
    const friction = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      types: ['step.failed', 'job.stalled', 'job.idle_polling_detected']
    })
    assert.equal(friction.totalMatched, 4)
    assert.equal(friction.stats.failedSteps, 2)
    assert.equal(friction.stats.stalledJobs, 1)
    assert.equal(friction.stats.idlePollingEvents, 1)
    assert.equal(friction.stats.securityBlocks, 0)

    // Filter by exact worktreePath (trailing slash normalized)
    const byWt = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      worktreePath: `${repoA}/`
    })
    assert.equal(byWt.totalMatched, 3)
    assert.ok(byWt.events.every((e) => e.worktreePath === repoA))

    // Filter by case-insensitive repoQuery
    const byRepoQ = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      repoQuery: 'BETA'
    })
    assert.equal(byRepoQ.totalMatched, 3)
    assert.ok(byRepoQ.events.every((e) => e.worktreePath === repoB))

    // Filter by agentId (case-insensitive exact match)
    const byAgent = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      agentId: 'CLAUDE'
    })
    assert.equal(byAgent.totalMatched, 2)
    assert.ok(byAgent.events.every((e) => e.agentId === 'claude'))

    // Filter by threadId
    const byThread = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      threadId: 'th_beta_2'
    })
    assert.equal(byThread.totalMatched, 2)
    assert.ok(byThread.events.every((e) => e.threadId === 'th_beta_2'))

    // Filter by sinceTs & untilTs
    const last24h = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      sinceTs: now - 24 * 3600 * 1000,
      untilTs: now - 40 * 60 * 1000
    })
    // Includes th_alpha_1 (-3h, -2h) and th_beta_2 (-90m); excludes -30m, -20m, and -48h
    assert.equal(last24h.totalMatched, 3)

    // Limit cap enforcement
    const limited = queryCrossThreadEvents({ threadsBaseDir: baseDir, limit: 2 })
    assert.equal(limited.totalMatched, 6)
    assert.equal(limited.events.length, 2)

    // Read-only threadsBaseDir fail-open: returns full query results without throwing when .event-index.json cannot be written
    const roDir = makeTempDir('v124-idx-ro-')
    try {
      seedMultiThreadFixture(roDir, now)
      fs.chmodSync(roDir, 0o500)
      const roRes = queryCrossThreadEvents({ threadsBaseDir: roDir, persist: true })
      assert.equal(roRes.ok, true)
      assert.equal(roRes.threadsScanned, 3)
      assert.equal(roRes.totalMatched, 6)
    } finally {
      try {
        fs.chmodSync(roDir, 0o700)
      } catch {
        // ignore
      }
      invalidateThreadEventsCache(null, roDir)
      fs.rmSync(roDir, { recursive: true, force: true })
    }
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Read-Only CLI `bin/sa-events` E2E
// ---------------------------------------------------------------------------

test('bin/sa-events CLI supports --json, --type, --since-hours, --stats, --no-persist, and exits 2 on invalid numeric flags', () => {
  const baseDir = makeTempDir('v124-cli-events-')
  const now = Date.now()
  try {
    seedMultiThreadFixture(baseDir, now)

    // --no-persist must NOT write `.event-index.json`
    const noPersistOut = execFileSync(
      process.execPath,
      [
        SA_EVENTS_BIN,
        '--threads-dir',
        baseDir,
        '--type',
        'step.failed,job.stalled',
        '--since-hours',
        '24',
        '--no-persist',
        '--json'
      ],
      { encoding: 'utf8' }
    )
    const noPersistJson = JSON.parse(noPersistOut)
    assert.equal(noPersistJson.ok, true)
    assert.equal(noPersistJson.totalMatched, 2, 'only last-24h step.failed + job.stalled should match')
    assert.equal(fs.existsSync(getCrossThreadEventIndexPath(baseDir)), false, '--no-persist must not write index file')

    // Default persist + --stats human output
    const statsOut = execFileSync(
      process.execPath,
      [SA_EVENTS_BIN, '--threads-dir', baseDir, '--stats'],
      { encoding: 'utf8' }
    )
    assert.match(statsOut, /Cross-Thread Event Index/)
    assert.match(statsOut, /failedSteps=2/)
    assert.match(statsOut, /## By Type/)
    assert.equal(fs.existsSync(getCrossThreadEventIndexPath(baseDir)), true)

    // Default human markdown table output
    const tableOut = execFileSync(
      process.execPath,
      [SA_EVENTS_BIN, '--threads-dir', baseDir, '--repo', 'alpha', '--limit', '2'],
      { encoding: 'utf8' }
    )
    assert.match(tableOut, /\| Time \(UTC\) \| Thread \| Repo \| Type \| Agent \| Detail \|/)
    assert.match(tableOut, /repo-alpha/)

    // Invalid numeric flags -> exit code 2 + clean stderr error
    const badCalls = [
      ['--threads-dir', baseDir, '--limit', '0'],
      ['--threads-dir', baseDir, '--limit', '-5'],
      ['--threads-dir', baseDir, '--limit', 'abc'],
      ['--threads-dir', baseDir, '--limit', '2.5'],
      ['--threads-dir', baseDir, '--since-hours', '0'],
      ['--threads-dir', baseDir, '--since-hours', '-3'],
      ['--threads-dir', baseDir, '--since-hours', 'not-a-number']
    ]
    for (const args of badCalls) {
      const res = spawnSync(process.execPath, [SA_EVENTS_BIN, ...args], { encoding: 'utf8' })
      assert.equal(res.status, 2, `expected exit 2 for args ${args.join(' ')}, got ${res.status}`)
      assert.match(res.stderr, /\[sa-events\] error:/i)
    }
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. `supervisor.queryEventIndex` RPC + `supervisorApi.ts` 1:1 Parity
// ---------------------------------------------------------------------------

test('supervisor.queryEventIndex RPC delegates cleanly through supervisor-chat and maintains 1:1 parity with supervisorApi.ts', async () => {
  const baseDir = makeTempDir('v124-rpc-events-')
  const storePath = path.join(baseDir, 'threads.json')
  const threadsBaseDir = path.join(baseDir, 'threads')
  const now = Date.now()
  let mgr = null
  try {
    fs.mkdirSync(threadsBaseDir, { recursive: true })
    const { repoA } = seedMultiThreadFixture(threadsBaseDir, now)

    const fakeSuperAgent = {
      getSnapshot: () => ({ roster: [], worktrees: [], projects: [], policy: {}, circuitBreaker: { tripped: false } }),
      refreshEnvironment: async () => {},
      updateRoutingPolicy: async () => {}
    }

    mgr = createSupervisorChatManager({
      storePath,
      threadsBaseDir,
      superAgent: fakeSuperAgent,
      externalSyncIntervalMs: 0
    })

    // Register panel RPC handlers against a minimal mock Orca host
    const handlers = new Map()
    const mockOrca = {
      panels: {
        handle: (name, fn) => {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        }
      }
    }
    registerPanelHandlers({
      orca: mockOrca,
      options: {},
      state: { orcaContext: {} },
      trackDisposable: () => {},
      openSuperWorkbench: async () => ({ ok: true }),
      refreshOrcaContext: async () => {},
      superAgent: fakeSuperAgent,
      supervisorChat: mgr,
      autoScheduler: { getSnapshot: () => ({}) },
      syncSuperStatus: () => {},
      updateStatusBar: async () => {},
      resolveFocusedProjectId: () => null,
      safePanelPost: () => {},
      safeHostCall: async () => ({})
    })

    assert.equal(handlers.has('supervisor.queryEventIndex'), true, 'supervisor.queryEventIndex RPC must be registered')
    const rpcFn = handlers.get('supervisor.queryEventIndex')
    const res = await rpcFn({
      types: ['step.failed', 'job.stalled'],
      worktreePath: repoA,
      limit: 10
    })
    assert.equal(res.ok, true)
    assert.equal(res.totalMatched, 2)
    assert.equal(res.stats.failedSteps, 1)
    assert.equal(res.stats.stalledJobs, 1)
    assert.ok(res.events.every((e) => e.worktreePath === repoA))

    // Verify barrel exposure on worker/index.mjs as well
    assert.equal(typeof backend.orchestrator.queryCrossThreadEvents, 'function')
    assert.equal(typeof backend.orchestrator.refreshCrossThreadEventIndex, 'function')

    // Verify 1:1 typed method parity in editor/src/lib/supervisorApi.ts
    const apiSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor', 'src', 'lib', 'supervisorApi.ts'), 'utf8')
    assert.match(apiSrc, /QUERY_EVENT_INDEX:\s*['"]supervisor\.queryEventIndex['"]/)
    assert.match(apiSrc, /export interface EventIndexQueryParams\b/)
    assert.match(apiSrc, /export interface EventIndexQueryResponse\b/)
    assert.match(apiSrc, /queryEventIndex:\s*\(params:\s*EventIndexQueryParams\s*=\s*\{\}\):\s*Promise<EventIndexQueryResponse>/)
  } finally {
    mgr?.stop()
    invalidateThreadEventsCache(null, threadsBaseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Mid-Run Cross-Worktree Blackboard Collaboration (`bin/sa-mem` + `wakeup-supervision.mjs`)
// ---------------------------------------------------------------------------

test('bin/sa-mem board-put/board-list/board-brief enforce strict two-repo isolation with --worktree and validated --scope', () => {
  const baseDir = makeTempDir('v124-samem-iso-')
  const repoA = path.join(baseDir, 'repo-alpha')
  const repoB = path.join(baseDir, 'repo-beta')
  fs.mkdirSync(repoA, { recursive: true })
  fs.mkdirSync(repoB, { recursive: true })

  const baseEnv = {
    ...process.env,
    SA_BLACKBOARD_DIR: baseDir,
    SA_THREAD_ID: 'th_v124_bb_iso',
    SA_WORKER_ID: 'worker-a'
  }
  delete baseEnv.SA_WORKTREE_PATH

  try {
    // 1. Put Repo A finding via explicit --worktree & --scope repo
    const putA = JSON.parse(
      execFileSync(
        process.execPath,
        [
          SA_MEM_BIN,
          'board-put',
          '--kind',
          'finding',
          '--key',
          'alpha-api-contract',
          '--summary',
          'ALPHA_ONLY_CONTRACT exported queryEventIndex()',
          '--worktree',
          repoA,
          '--scope',
          'repo',
          '--json'
        ],
        { env: baseEnv, encoding: 'utf8' }
      )
    )
    assert.equal(putA.ok, true)
    assert.equal(putA.entry.scope, 'repo')
    assert.equal(putA.entry.worktreePath, path.resolve(repoA).replace(/\\/g, '/'))

    // 2. Put Repo B finding using default SA_WORKTREE_PATH env (no explicit --worktree flag)
    const putB = JSON.parse(
      execFileSync(
        process.execPath,
        [
          SA_MEM_BIN,
          'board-put',
          '--kind',
          'finding',
          '--key',
          'beta-schema-change',
          '--summary',
          'BETA_ONLY_SCHEMA added status column',
          '--json'
        ],
        { env: { ...baseEnv, SA_WORKTREE_PATH: repoB }, encoding: 'utf8' }
      )
    )
    assert.equal(putB.ok, true)
    assert.equal(putB.entry.scope, 'repo')
    assert.equal(putB.entry.worktreePath, path.resolve(repoB).replace(/\\/g, '/'))

    // 3. Put thread_global entry visible to both repos
    const putGlobal = JSON.parse(
      execFileSync(
        process.execPath,
        [
          SA_MEM_BIN,
          'board-put',
          '--kind',
          'env_fact',
          '--key',
          'shared-node-version',
          '--summary',
          'GLOBAL_SHARED_FACT Node 22 ESM',
          '--scope',
          'thread_global',
          '--json'
        ],
        { env: { ...baseEnv, SA_WORKTREE_PATH: repoA }, encoding: 'utf8' }
      )
    )
    assert.equal(putGlobal.ok, true)
    assert.equal(putGlobal.entry.scope, 'thread_global')

    // 4. Reject invalid --scope enum with exit code 2
    const badScope = spawnSync(
      process.execPath,
      [
        SA_MEM_BIN,
        'board-put',
        '--key',
        'bad-scope',
        '--summary',
        'should fail',
        '--scope',
        'workspace_all'
      ],
      { env: baseEnv, encoding: 'utf8' }
    )
    assert.equal(badScope.status, 2)
    assert.match(badScope.stderr, /invalid --scope/i)

    // 5. board-list --worktree repoA sees ONLY repoA + thread_global
    const listA = JSON.parse(
      execFileSync(
        process.execPath,
        [SA_MEM_BIN, 'board-list', '--worktree', repoA, '--json'],
        { env: baseEnv, encoding: 'utf8' }
      )
    )
    const keysA = listA.entries.map((e) => e.key).sort()
    assert.deepEqual(keysA, ['alpha-api-contract', 'shared-node-version'])

    // 6. board-list --worktree repoB sees ONLY repoB + thread_global
    const listB = JSON.parse(
      execFileSync(
        process.execPath,
        [SA_MEM_BIN, 'board-list', '--worktree', repoB, '--json'],
        { env: baseEnv, encoding: 'utf8' }
      )
    )
    const keysB = listB.entries.map((e) => e.key).sort()
    assert.deepEqual(keysB, ['beta-schema-change', 'shared-node-version'])

    // 7. board-brief --worktree repoB strictly isolates repoA findings
    const briefB = JSON.parse(
      execFileSync(
        process.execPath,
        [SA_MEM_BIN, 'board-brief', '--worktree', repoB, '--json'],
        { env: baseEnv, encoding: 'utf8' }
      )
    )
    assert.equal(briefB.entryCount, 2)
    assert.match(briefB.text, /BETA_ONLY_SCHEMA/)
    assert.match(briefB.text, /GLOBAL_SHARED_FACT/)
    assert.doesNotMatch(briefB.text, /ALPHA_ONLY_CONTRACT/)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('prepareWorkerBlackboardContext appends concise [Mid-Run Blackboard Sync] guidance (<= 280 chars) for build/parallel workers', () => {
  const baseDir = makeTempDir('v124-midrun-sync-')
  const repoA = path.join(baseDir, 'repo-a')
  const scratchDir = path.join(baseDir, 'scratch')
  fs.mkdirSync(repoA, { recursive: true })
  fs.mkdirSync(scratchDir, { recursive: true })

  try {
    const shortBlock = buildMidRunBlackboardSyncBlock('th_sync_123')
    assert.ok(shortBlock.length <= 280, `sync block must be <= 280 chars, got ${shortBlock.length}`)
    assert.match(shortBlock, /\[Mid-Run Blackboard Sync\]/)
    assert.match(shortBlock, /sa-mem board-put --thread th_sync_123 --kind finding --key <slug> --summary "<change>" --worktree "\$SA_WORKTREE_PATH"/)
    assert.match(shortBlock, /sa-mem board-list --thread th_sync_123 --worktree "\$SA_WORKTREE_PATH"/)

    // Long thread ID falls back cleanly to $SA_THREAD_ID while staying <= 280 chars
    const longBlock = buildMidRunBlackboardSyncBlock('thread_with_extremely_long_identifier_exceeding_budget_123456')
    assert.ok(longBlock.length <= 280, `long-thread sync block must be <= 280 chars, got ${longBlock.length}`)
    assert.match(longBlock, /\$SA_THREAD_ID/)

    const ctx = prepareWorkerBlackboardContext({
      threadId: 'th_sync_123',
      threadsBaseDir: baseDir,
      scratchDir,
      effectiveCwd: repoA,
      worktreePath: repoA,
      pill: { key: 'fh_build_1', title: 'Update shared RPC contract', agentId: 'codex' },
      stepRole: 'implement',
      stepCmdSpec: { mode: 'build' },
      command: 'sa-worker --role implement -- "edit worker/orchestrator/rpc-registry.mjs"',
      beforeHead: 'sha_abc123'
    })

    assert.ok(ctx.blackboardBriefFile && fs.existsSync(ctx.blackboardBriefFile), 'brief file should be written')
    const briefContent = fs.readFileSync(ctx.blackboardBriefFile, 'utf8')
    assert.match(briefContent, /\[Mid-Run Blackboard Sync\]/)
    assert.match(briefContent, /sa-mem board-put --thread th_sync_123/)
    assert.match(briefContent, /sa-mem board-list --thread th_sync_123/)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. P1-02: Scope-Aware Blackboard Entry Identity (Same Key Across Two Repos)
// ---------------------------------------------------------------------------

test('P1-02: scope-aware blackboard identity keeps same kind+key distinct across Repo A and Repo B and isolates claim release', () => {
  const baseDir = makeTempDir('v124-p102-scope-')
  const repoA = path.join(baseDir, 'repo-alpha')
  const repoB = path.join(baseDir, 'repo-beta')
  fs.mkdirSync(repoA, { recursive: true })
  fs.mkdirSync(repoB, { recursive: true })
  const threadId = 'th_p102_two_repos'

  const baseEnv = {
    ...process.env,
    SA_BLACKBOARD_DIR: baseDir,
    SA_THREAD_ID: threadId,
    SA_WORKER_ID: 'worker-p102'
  }
  delete baseEnv.SA_WORKTREE_PATH

  try {
    // Write identical key `finding/api` for BOTH Repo A and Repo B via CLI
    execFileSync(
      process.execPath,
      [
        SA_MEM_BIN,
        'board-put',
        '--kind',
        'finding',
        '--key',
        'api',
        '--summary',
        'ALPHA_API_FINDING v1',
        '--worktree',
        repoA,
        '--scope',
        'repo',
        '--json'
      ],
      { env: baseEnv, encoding: 'utf8' }
    )
    execFileSync(
      process.execPath,
      [
        SA_MEM_BIN,
        'board-put',
        '--kind',
        'finding',
        '--key',
        'api',
        '--summary',
        'BETA_API_FINDING v1',
        '--worktree',
        repoB,
        '--scope',
        'repo',
        '--json'
      ],
      { env: baseEnv, encoding: 'utf8' }
    )

    // Claim identical key `claim_lock/src-api` for BOTH Repo A and Repo B
    execFileSync(
      process.execPath,
      [
        SA_MEM_BIN,
        'board-claim',
        '--key',
        'src-api',
        '--paths',
        'src/api.mjs',
        '--worktree',
        repoA,
        '--scope',
        'repo',
        '--json'
      ],
      { env: baseEnv, encoding: 'utf8' }
    )
    execFileSync(
      process.execPath,
      [
        SA_MEM_BIN,
        'board-claim',
        '--key',
        'src-api',
        '--paths',
        'src/api.mjs',
        '--worktree',
        repoB,
        '--scope',
        'repo',
        '--json'
      ],
      { env: baseEnv, encoding: 'utf8' }
    )

    // Both finding/api AND both claim_lock/src-api must survive independently on disk
    const fullBoard = readSessionBlackboard(threadId, { baseDir })
    const apiFindings = fullBoard.entries.filter((e) => e.kind === 'finding' && e.key === 'api')
    const apiClaims = fullBoard.entries.filter((e) => e.kind === 'claim_lock' && e.key === 'src-api')
    assert.equal(apiFindings.length, 2, 'both Repo A and Repo B finding/api entries must survive')
    assert.equal(apiClaims.length, 2, 'both Repo A and Repo B claim_lock/src-api entries must survive')
    assert.notEqual(apiFindings[0].id, apiFindings[1].id, 'scoped entries must receive distinct IDs')
    assert.notEqual(apiClaims[0].id, apiClaims[1].id, 'scoped claim locks must receive distinct IDs')

    // Each repo's `board-list --worktree` sees ONLY its own entry for each kind
    const listA = JSON.parse(
      execFileSync(process.execPath, [SA_MEM_BIN, 'board-list', '--worktree', repoA, '--json'], {
        env: baseEnv,
        encoding: 'utf8'
      })
    )
    assert.equal(listA.entries.length, 2)
    assert.equal(listA.entries.find((e) => e.kind === 'finding').summary, 'ALPHA_API_FINDING v1')
    assert.equal(listA.entries.find((e) => e.kind === 'claim_lock').status, 'active')
    assert.equal(listA.entries.some((e) => e.summary.includes('BETA_API_FINDING')), false)

    const listB = JSON.parse(
      execFileSync(process.execPath, [SA_MEM_BIN, 'board-list', '--worktree', repoB, '--json'], {
        env: baseEnv,
        encoding: 'utf8'
      })
    )
    assert.equal(listB.entries.length, 2)
    assert.equal(listB.entries.find((e) => e.kind === 'finding').summary, 'BETA_API_FINDING v1')
    assert.equal(listB.entries.find((e) => e.kind === 'claim_lock').status, 'active')
    assert.equal(listB.entries.some((e) => e.summary.includes('ALPHA_API_FINDING')), false)

    // Releasing Repo A's claim via CLI (`board-release --worktree repoA`) leaves Repo B's claim active
    const relA = JSON.parse(
      execFileSync(
        process.execPath,
        [SA_MEM_BIN, 'board-release', '--key', 'src-api', '--worktree', repoA, '--scope', 'repo', '--json'],
        { env: baseEnv, encoding: 'utf8' }
      )
    )
    assert.equal(relA.ok, true)
    assert.equal(relA.released, true)
    assert.equal(relA.entry.status, 'resolved')

    const afterRelA = readSessionBlackboard(threadId, { baseDir })
    const claimA = afterRelA.entries.find(
      (e) => e.kind === 'claim_lock' && e.key === 'src-api' && e.worktreePath === path.resolve(repoA).replace(/\\/g, '/')
    )
    const claimB = afterRelA.entries.find(
      (e) => e.kind === 'claim_lock' && e.key === 'src-api' && e.worktreePath === path.resolve(repoB).replace(/\\/g, '/')
    )
    assert.equal(claimA.status, 'resolved', 'Repo A claim must be resolved')
    assert.equal(claimB.status, 'active', 'Repo B claim must remain active after Repo A release')

    // Releasing Repo B via direct API `releaseClaimLock` resolves Repo B cleanly
    const relB = releaseClaimLock(threadId, 'src-api', { baseDir, worktreePath: repoB, scope: 'repo' })
    assert.equal(relB.ok, true)
    assert.equal(relB.released, true)
    assert.equal(relB.entry.status, 'resolved')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. P1-03: Cross-Process Lock Serialization on `blackboard.json`
// ---------------------------------------------------------------------------

test('P1-03: 6 concurrent child Node processes upserting distinct keys preserve 6/6 writes with zero lost updates', async () => {
  const baseDir = makeTempDir('v124-p103-lock-')
  const threadId = 'th_p103_concurrent'
  const moduleUrl = pathToFileURL(path.join(PLUGIN_ROOT, 'worker', 'knowledge', 'session-blackboard.mjs')).href

  try {
    const workerCount = 6
    const childScript = `
      import { upsertBlackboardEntry } from ${JSON.stringify(moduleUrl)};
      const idx = Number(process.argv[1]);
      const baseDir = process.argv[2];
      const threadId = process.argv[3];
      const res = upsertBlackboardEntry(
        threadId,
        {
          kind: 'finding',
          key: 'parallel-key-' + idx,
          summary: 'Concurrent write from worker ' + idx,
          author: 'proc-' + idx,
          scope: 'thread_global'
        },
        { baseDir }
      );
      process.stdout.write(JSON.stringify({ ok: res.ok, key: res.entry.key }) + '\\n');
    `

    const runs = Array.from({ length: workerCount }, (_, idx) => {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, String(idx), baseDir, threadId], {
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8')
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8')
        })
        child.on('error', reject)
        child.on('close', (code) => {
          resolve({ idx, code, stdout: stdout.trim(), stderr: stderr.trim() })
        })
      })
    })

    const results = await Promise.all(runs)
    for (const r of results) {
      assert.equal(r.code, 0, `worker ${r.idx} failed (code=${r.code}): ${r.stderr}`)
      const parsed = JSON.parse(r.stdout)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.key, `parallel-key-${r.idx}`)
    }

    const finalBoard = readSessionBlackboard(threadId, { baseDir })
    const keys = finalBoard.entries.map((e) => e.key).sort()
    assert.deepEqual(
      keys,
      Array.from({ length: workerCount }, (_, i) => `parallel-key-${i}`),
      'all 6 concurrent child writes must survive in final blackboard.json'
    )

    // Verify dead-PID stale lock recovery + live-PID protection on withBlackboardLock
    const bbPath = getBlackboardPath(threadId, baseDir)
    const lockPath = `${bbPath}.lock`
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 99999999, createdAt: Date.now(), token: 'dead-owner-token' })}\n`,
      { mode: 0o600 }
    )
    const recoveredVal = withBlackboardLock(bbPath, () => 'reclaimed_ok', { timeoutMs: 2000 })
    assert.equal(recoveredVal, 'reclaimed_ok', 'dead-PID lock must be reclaimed safely')
    assert.equal(fs.existsSync(lockPath), false, 'lockfile must be cleaned up on release')

    // Live-PID lock MUST NOT be reclaimed even if artificially aged > 15s
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000, token: 'live-owner-token' })}\n`,
      { mode: 0o600 }
    )
    const oldTime = new Date(Date.now() - 60_000)
    fs.utimesSync(lockPath, oldTime, oldTime)
    assert.throws(
      () => withBlackboardLock(bbPath, () => 'should_not_run', { staleMs: 100, timeoutMs: 180 }),
      (err) => err?.code === 'BLACKBOARD_LOCK_TIMEOUT',
      'live-PID lock must NEVER be reclaimed based on age alone'
    )
    fs.unlinkSync(lockPath)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 8. P2-05: Complete Field Redaction + Strict Cached Record Validation
// ---------------------------------------------------------------------------

test('P2-05: redacts secret-shaped values in status & all textual fields and rebuilds cleanly on tampered cached records', () => {
  const baseDir = makeTempDir('v124-p205-sec-')
  const now = Date.now()
  const { apiKey, bearer, ghTok } = buildSyntheticSecrets()
  const statusSecret = ['sk', 'test', '99887766554433221100'].join('_')
  const agentSecret = ['ghp', 'AaBbCcDdEeFfGgHh123456'].join('_')

  try {
    appendThreadEvent(
      'th_p205_redact',
      {
        ts: now - 10_000,
        turnId: `turn-${apiKey}`,
        worktreePath: path.join(baseDir, 'repo-sec'),
        worktreeName: `repo-${ghTok}`,
        type: 'step.failed',
        payload: {
          pillKey: `token=${bearer}`,
          title: `Check secret ${apiKey}`,
          agentId: `agent-${agentSecret}`,
          vendor: `Bearer ${bearer}`,
          status: `err:${statusSecret}`,
          error: `fail token=${ghTok}`,
          elapsedMs: 320
        }
      },
      baseDir
    )

    const first = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(first.ok, true)
    assert.equal(first.threadsRebuilt, 1)
    assert.equal(first.events.length, 1)

    const ev = first.events[0]
    assert.equal(isValidCachedEventRecord(ev, 'th_p205_redact'), true)
    assert.ok(ALLOWED_INDEXED_EVENT_FIELDS.includes('status'))

    const serializedQuery = JSON.stringify(first)
    const serializedDisk = fs.readFileSync(first.indexPath, 'utf8')
    for (const secretVal of [apiKey, bearer, ghTok, statusSecret, agentSecret]) {
      assert.equal(serializedQuery.includes(secretVal), false, `query output leaked secret: ${secretVal}`)
      assert.equal(serializedDisk.includes(secretVal), false, `persisted index leaked secret: ${secretVal}`)
    }
    assert.match(ev.status, /REDACTED/, 'status field must be redacted')

    // Tamper with `.event-index.json` by injecting an unexpected field (`extraEvil: 1`) while keeping (mtimeMs, size) unchanged
    const diskObj = JSON.parse(serializedDisk)
    diskObj.threads.th_p205_redact.events[0].extraEvil = 1
    fs.writeFileSync(first.indexPath, `${JSON.stringify(diskObj)}\n`, { mode: 0o600 })

    assert.equal(isValidCachedEventRecord(diskObj.threads.th_p205_redact.events[0], 'th_p205_redact'), false)

    const rebuiltFromEvil = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(rebuiltFromEvil.ok, true)
    assert.ok(rebuiltFromEvil.threadsRebuilt >= 1, 'tampered cached record must force thread rebuild')
    assert.equal(rebuiltFromEvil.events.length, 1)
    assert.equal(Object.prototype.hasOwnProperty.call(rebuiltFromEvil.events[0], 'extraEvil'), false)

    // Tamper with a bad field type (seq: "not-a-number") while keeping (mtimeMs, size) unchanged
    const diskObj2 = JSON.parse(fs.readFileSync(first.indexPath, 'utf8'))
    diskObj2.threads.th_p205_redact.events[0].seq = 'bad-seq'
    fs.writeFileSync(first.indexPath, `${JSON.stringify(diskObj2)}\n`, { mode: 0o600 })

    const rebuiltFromBadType = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.ok(rebuiltFromBadType.threadsRebuilt >= 1, 'bad cached field type must force thread rebuild')
    assert.equal(typeof rebuiltFromBadType.events[0].seq, 'number')
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 9. P2-06: Bounded Tail Reads + Oversized Line Skip + Async Non-Blocking Refresh
// ---------------------------------------------------------------------------

test('P2-06: bounded tail reader enforces maxReadBytesPerThread & maxLineBytes and async refresh yields cleanly', async () => {
  const baseDir = makeTempDir('v124-p206-tail-')
  const now = Date.now()
  const threadDir = path.join(baseDir, 'th_p206_big')
  const eventsPath = path.join(threadDir, 'events.jsonl')

  try {
    assert.equal(DEFAULT_MAX_READ_BYTES_PER_THREAD, 1_048_576)
    assert.equal(DEFAULT_EVENT_INDEX_MAX_LINE_BYTES, 65_536)

    fs.mkdirSync(threadDir, { recursive: true })
    const lines = []
    // Write 120 events (~35KB total) with EARLY_HEAD_CANARY in early records and RECENT_TAIL_CANARY in last records
    for (let i = 1; i <= 120; i += 1) {
      const marker = i <= 10 ? `EARLY_HEAD_CANARY_${i}` : i >= 115 ? `RECENT_TAIL_CANARY_${i}` : `MID_EVENT_${i}`
      lines.push(
        JSON.stringify({
          seq: i,
          ts: now - (200 - i) * 1000,
          threadId: 'th_p206_big',
          type: 'step.completed',
          worktreeName: 'repo-big',
          payload: {
            title: `${marker} ${'x'.repeat(160)}`,
            status: 'done',
            agentId: 'codex'
          }
        })
      )
    }
    // Also inject a single corrupt oversized line (> maxLineBytes) near the tail followed by a clean final event
    lines.push(
      JSON.stringify({
        seq: 121,
        ts: now - 500,
        threadId: 'th_p206_big',
        type: 'step.failed',
        payload: { title: 'OVERSIZED_LINE_CANARY', error: 'Z'.repeat(5000) }
      })
    )
    lines.push(
      JSON.stringify({
        seq: 122,
        ts: now,
        threadId: 'th_p206_big',
        type: 'step.completed',
        worktreeName: 'repo-big',
        payload: { title: 'FINAL_CLEAN_TAIL_EVENT', status: 'done', agentId: 'codex' }
      })
    )
    fs.writeFileSync(eventsPath, `${lines.join('\n')}\n`, 'utf8')

    // Directly test readBoundedTailLines with small byte budget (4096) and small line budget (2048)
    const tail = readBoundedTailLines(eventsPath, { maxReadBytes: 4096, maxLineBytes: 2048 })
    assert.equal(tail.truncatedHead, true, 'must seek near tail rather than reading from byte 0')
    assert.ok(tail.bytesRead <= 4096, `expected bytesRead <= 4096, got ${tail.bytesRead}`)
    assert.equal(tail.skippedOversizedLines, 0, '5KB line sits before the 4096-byte tail window or is dropped/skipped')

    // Test with 8192 byte window so oversized 5KB line IS inside the tail window -> must be skipped by maxLineBytes=2048
    const tailWithOversized = readBoundedTailLines(eventsPath, { maxReadBytes: 8192, maxLineBytes: 2048 })
    assert.equal(tailWithOversized.truncatedHead, true)
    assert.equal(tailWithOversized.skippedOversizedLines, 1, 'oversized line exceeding maxLineBytes must be skipped')
    assert.equal(
      tailWithOversized.lines.some((l) => l.includes('OVERSIZED_LINE_CANARY')),
      false
    )
    assert.equal(
      tailWithOversized.lines.some((l) => l.includes('FINAL_CLEAN_TAIL_EVENT')),
      true
    )

    // Query with maxReadBytesPerThread=4096 -> succeeds cleanly, returns recent tail events, omits early head events
    const boundedRes = queryCrossThreadEvents({
      threadsBaseDir: baseDir,
      maxReadBytesPerThread: 4096,
      maxLineBytes: 2048,
      limit: 50
    })
    assert.equal(boundedRes.ok, true)
    assert.equal(boundedRes.threadsScanned, 1)
    assert.equal(boundedRes.threadsRebuilt, 1)
    assert.ok(boundedRes.events.some((e) => e.title.includes('FINAL_CLEAN_TAIL_EVENT')))
    assert.equal(
      boundedRes.events.some((e) => e.title.includes('EARLY_HEAD_CANARY')),
      false,
      'bounded tail read must not read earlier bytes outside maxReadBytesPerThread'
    )

    // Add a second thread and verify async refresh & async query yield cleanly between threads
    appendThreadEvent(
      'th_p206_second',
      {
        ts: now + 1000,
        type: 'step.completed',
        worktreeName: 'repo-second',
        payload: { title: 'ASYNC_SECOND_THREAD', status: 'done', agentId: 'claude' }
      },
      baseDir
    )
    const asyncRefreshed = await refreshCrossThreadEventIndexAsync({
      threadsBaseDir: baseDir,
      maxReadBytesPerThread: 8192,
      maxLineBytes: 2048
    })
    assert.equal(asyncRefreshed.ok, true)
    assert.equal(asyncRefreshed.threadsScanned, 2)
    assert.equal(asyncRefreshed.threadsRebuilt, 2)

    const asyncQuery = await queryCrossThreadEventsAsync({
      threadsBaseDir: baseDir,
      maxReadBytesPerThread: 8192,
      maxLineBytes: 2048,
      limit: 20
    })
    assert.equal(asyncQuery.ok, true)
    assert.equal(asyncQuery.threadsScanned, 2)
    assert.equal(asyncQuery.threadsRebuilt, 0, 'warm cache hit on second async query')
    assert.ok(asyncQuery.events.some((e) => e.title.includes('ASYNC_SECOND_THREAD')))
    assert.ok(asyncQuery.events.some((e) => e.title.includes('FINAL_CLEAN_TAIL_EVENT')))
    assert.equal(asyncQuery.events.some((e) => e.title.includes('OVERSIZED_LINE_CANARY')), false)
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 10. Codex Round 2 Regressions: R2-01..R2-04
// ---------------------------------------------------------------------------

test('R2-01: epoch-numbered O_EXCL reclaim recovers when both main lock and epoch-0 guard are abandoned without clobbering live owners', async () => {
  const baseDir = makeTempDir('v124-r201-reclaim-')
  const threadId = 'th_r201_abandoned_guard'
  const moduleUrl = pathToFileURL(path.join(PLUGIN_ROOT, 'worker', 'knowledge', 'session-blackboard.mjs')).href

  try {
    const bbPath = getBlackboardPath(threadId, baseDir)
    fs.mkdirSync(path.dirname(bbPath), { recursive: true, mode: 0o700 })
    const lockPath = `${bbPath}.lock`

    // Plant a dead-PID main lock AND a dead-PID abandoned epoch-0 reclaim guard matching its staleId
    const deadPayload = JSON.stringify({ pid: 99999998, createdAt: Date.now() - 30_000, token: 'dead-main-r201' })
    fs.writeFileSync(lockPath, `${deadPayload}\n`, { mode: 0o600 })
    const lockIno = fs.statSync(lockPath).ino
    const hashPart = crypto
      .createHash('sha256')
      .update(`${lockIno}:dead-main-r201:${deadPayload}`)
      .digest('hex')
      .slice(0, 12)
    const staleId = `${lockIno}_${hashPart}`
    const abandonedEpoch0 = `${lockPath}.reclaim.${staleId}.0`
    fs.writeFileSync(
      abandonedEpoch0,
      `${JSON.stringify({ pid: 99999997, createdAt: Date.now() - 30_000, token: 'dead-guard-epoch0' })}\n`,
      { mode: 0o600 }
    )

    // Race 6 concurrent child processes against the simultaneously abandoned main lock + epoch-0 guard
    const workerCount = 6
    const childScript = `
      import { upsertBlackboardEntry } from ${JSON.stringify(moduleUrl)};
      const idx = Number(process.argv[1]);
      const baseDir = process.argv[2];
      const threadId = process.argv[3];
      const res = upsertBlackboardEntry(
        threadId,
        {
          kind: 'finding',
          key: 'r201-key-' + idx,
          summary: 'Recovered write ' + idx,
          author: 'r201-proc-' + idx,
          scope: 'thread_global'
        },
        { baseDir }
      );
      process.stdout.write(JSON.stringify({ ok: res.ok, key: res.entry.key }) + '\\n');
    `

    const runs = Array.from({ length: workerCount }, (_, idx) => {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, String(idx), baseDir, threadId], {
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8')
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8')
        })
        child.on('error', reject)
        child.on('close', (code) => {
          resolve({ idx, code, stdout: stdout.trim(), stderr: stderr.trim() })
        })
      })
    })

    const results = await Promise.all(runs)
    for (const r of results) {
      assert.equal(r.code, 0, `worker ${r.idx} failed (code=${r.code}): ${r.stderr}`)
      const parsed = JSON.parse(r.stdout)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.key, `r201-key-${r.idx}`)
    }

    const board = readSessionBlackboard(threadId, { baseDir })
    assert.deepEqual(
      board.entries.map((e) => e.key).sort(),
      Array.from({ length: workerCount }, (_, i) => `r201-key-${i}`),
      'all 6 concurrent writes must survive abandoned-guard recovery with zero lost updates'
    )

    // Verify abandoned epoch-0 guard and main lock were cleanly cleaned up
    const remainingFiles = fs.readdirSync(path.dirname(bbPath)).filter((f) => f.includes('.lock'))
    assert.deepEqual(remainingFiles, [], `expected zero leftover lock/reclaim files, found: ${remainingFiles.join(', ')}`)

    // Verify a live epoch-0 guard blocks reclamation rather than being unlinked
    const deadPayload2 = JSON.stringify({ pid: 99999996, createdAt: Date.now() - 30_000, token: 'dead-main-live-guard' })
    fs.writeFileSync(lockPath, `${deadPayload2}\n`, { mode: 0o600 })
    const lockIno2 = fs.statSync(lockPath).ino
    const hashPart2 = crypto
      .createHash('sha256')
      .update(`${lockIno2}:dead-main-live-guard:${deadPayload2}`)
      .digest('hex')
      .slice(0, 12)
    const liveGuardPath = `${lockPath}.reclaim.${lockIno2}_${hashPart2}.0`
    fs.writeFileSync(
      liveGuardPath,
      `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'live-reclaim-guard' })}\n`,
      { mode: 0o600 }
    )
    assert.throws(
      () => withBlackboardLock(bbPath, () => 'must_not_run', { staleMs: 100, timeoutMs: 180 }),
      (err) => err?.code === 'BLACKBOARD_LOCK_TIMEOUT',
      'live reclaim guard must not be unlinked or bypassed'
    )
    assert.equal(fs.existsSync(liveGuardPath), true, 'live reclaim guard must remain intact')
    assert.equal(fs.existsSync(lockPath), true, 'main lock must not be unlinked while live guard owns reclaim')
    fs.unlinkSync(liveGuardPath)
    fs.unlinkSync(lockPath)

    // Deterministic suspended-creator interleaving #1:
    // Creator A pauses AFTER atomic `fs.linkSync` publishes epoch-1 guard for > staleMs (backdated 60s).
    // Because `linkSync` publishes fully-initialized JSON atomically (never 0 bytes), Contender B sees
    // Creator A's live PID, MUST NOT classify epoch-1 as `corrupt_old`, and MUST NOT create epoch-2.
    const deadPayload3 = JSON.stringify({ pid: 99999995, createdAt: Date.now() - 30_000, token: 'dead-main-suspend-after' })
    fs.writeFileSync(lockPath, `${deadPayload3}\n`, { mode: 0o600 })
    const lockIno3 = fs.statSync(lockPath).ino
    const hashPart3 = crypto
      .createHash('sha256')
      .update(`${lockIno3}:dead-main-suspend-after:${deadPayload3}`)
      .digest('hex')
      .slice(0, 12)
    const staleId3 = `${lockIno3}_${hashPart3}`
    const abandoned3Epoch0 = `${lockPath}.reclaim.${staleId3}.0`
    const expected3Epoch1 = `${lockPath}.reclaim.${staleId3}.1`
    const forbidden3Epoch2 = `${lockPath}.reclaim.${staleId3}.2`
    fs.writeFileSync(
      abandoned3Epoch0,
      `${JSON.stringify({ pid: 99999994, createdAt: Date.now() - 30_000, token: 'dead-guard-3-0' })}\n`,
      { mode: 0o600 }
    )

    const origLinkSync = fs.linkSync
    let afterLinkChecked = false
    fs.linkSync = (existingPath, newPath) => {
      origLinkSync(existingPath, newPath)
      if (!afterLinkChecked && newPath === expected3Epoch1) {
        afterLinkChecked = true
        // Immediately after linkSync, target must already be complete valid JSON with live PID (never 0 bytes)
        const published = JSON.parse(fs.readFileSync(expected3Epoch1, 'utf8').trim())
        assert.equal(published.pid, process.pid, 'atomically published guard must already contain live creator PID')
        assert.ok(typeof published.token === 'string' && published.token.length > 0)
        // Simulate Creator A suspended for 60s (> staleMs=50)
        const aged = new Date(Date.now() - 60_000)
        fs.utimesSync(expected3Epoch1, aged, aged)
        // Contender B arrives during Creator A's pause -> must back off and NEVER create epoch-2
        assert.throws(
          () => withBlackboardLock(bbPath, () => 'contender_b_should_not_enter', { staleMs: 50, timeoutMs: 140 }),
          (err) => err?.code === 'BLACKBOARD_LOCK_TIMEOUT',
          'Contender B must respect atomically published aged live guard rather than creating epoch-2'
        )
        assert.equal(fs.existsSync(forbidden3Epoch2), false, 'Contender B must NEVER create epoch-2 against live epoch-1')
      }
    }
    try {
      const creatorResult = withBlackboardLock(bbPath, () => 'creator_a_completed', { staleMs: 50, timeoutMs: 2000 })
      assert.equal(creatorResult, 'creator_a_completed')
      assert.equal(afterLinkChecked, true, 'suspended-after-linkSync interleaving hook must have executed')
    } finally {
      fs.linkSync = origLinkSync
    }

    // Deterministic suspended-creator interleaving #2:
    // Creator A pauses BEFORE `fs.linkSync` publishes epoch-1 (staging file exists, target does NOT exist yet).
    // Contender B runs to completion, and a new live owner acquires `lockPath`. When Creator A resumes,
    // it MUST NOT unlink the new live owner's replacement lock.
    const deadPayload4 = JSON.stringify({ pid: 99999993, createdAt: Date.now() - 30_000, token: 'dead-main-suspend-before' })
    fs.writeFileSync(lockPath, `${deadPayload4}\n`, { mode: 0o600 })
    const lockIno4 = fs.statSync(lockPath).ino
    const hashPart4 = crypto
      .createHash('sha256')
      .update(`${lockIno4}:dead-main-suspend-before:${deadPayload4}`)
      .digest('hex')
      .slice(0, 12)
    const staleId4 = `${lockIno4}_${hashPart4}`
    const abandoned4Epoch0 = `${lockPath}.reclaim.${staleId4}.0`
    const expected4Epoch1 = `${lockPath}.reclaim.${staleId4}.1`
    fs.writeFileSync(
      abandoned4Epoch0,
      `${JSON.stringify({ pid: 99999992, createdAt: Date.now() - 30_000, token: 'dead-guard-4-0' })}\n`,
      { mode: 0o600 }
    )

    let beforeLinkHooked = false
    const liveReplacementPayload = `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'live-replacement-owner' })}\n`
    fs.linkSync = (existingPath, newPath) => {
      if (!beforeLinkHooked && newPath === expected4Epoch1) {
        beforeLinkHooked = true
        // Before linkSync, epoch-1 must NOT exist on disk (no empty-file window)
        assert.equal(fs.existsSync(expected4Epoch1), false, 'epoch-1 must not exist before atomic linkSync')
        // While Creator A is paused, Contender B reclaims the dead lock cleanly
        const bVal = withBlackboardLock(bbPath, () => 'contender_b_won', { staleMs: 50, timeoutMs: 2000 })
        assert.equal(bVal, 'contender_b_won')
        // A fresh live owner now holds `lockPath`
        fs.writeFileSync(lockPath, liveReplacementPayload, { mode: 0o600 })
      }
      return origLinkSync(existingPath, newPath)
    }
    try {
      assert.throws(
        () => withBlackboardLock(bbPath, () => 'creator_a_must_not_steal', { staleMs: 50, timeoutMs: 180 }),
        (err) => err?.code === 'BLACKBOARD_LOCK_TIMEOUT',
        'Creator A resuming after live replacement must time out instead of unlinking live owner'
      )
      assert.equal(beforeLinkHooked, true, 'suspended-before-linkSync interleaving hook must have executed')
      assert.equal(fs.existsSync(lockPath), true, 'live replacement lock must survive Creator A resuming')
      assert.equal(fs.readFileSync(lockPath, 'utf8'), liveReplacementPayload, 'live replacement lock contents must be untouched')
    } finally {
      fs.linkSync = origLinkSync
      try {
        fs.unlinkSync(lockPath)
      } catch {
        // ignore
      }
    }

    // Fail-closed guarantee: when POSIX linkSync is unavailable (e.g. EOPNOTSUPP), NEVER fall back to
    // non-atomic open('wx') + write; rethrow cleanly and remove the temporary `.init.*` staging file.
    fs.linkSync = () => {
      const err = new Error('hardlinks unsupported')
      err.code = 'EOPNOTSUPP'
      throw err
    }
    try {
      assert.throws(
        () => withBlackboardLock(bbPath, () => 'must_not_run', { staleMs: 50, timeoutMs: 200 }),
        (err) => err?.code === 'EOPNOTSUPP',
        'must fail closed when atomic linkSync is unsupported'
      )
      assert.equal(fs.existsSync(lockPath), false, 'failed-closed lock must not leave lockPath behind')
    } finally {
      fs.linkSync = origLinkSync
    }

    const leftoverAfterHooks = fs.readdirSync(path.dirname(bbPath)).filter((f) => f.includes('.lock'))
    assert.deepEqual(leftoverAfterHooks, [], `expected zero leftover lock/init/reclaim files, found: ${leftoverAfterHooks.join(', ')}`)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('R2-02: EVENT_INDEX_VERSION=2 forces rebuild of legacy v1 unredacted caches and redacts secrets embedded in worktreePath', () => {
  const baseDir = makeTempDir('v124-r202-v2-')
  const now = Date.now()
  const pathToken = ['sk', 'proj', 'PathSecret112233445566'].join('-')
  const legacyVendorSecret = ['ghp', 'LegacyV1VendorSecret998877'].join('_')
  const syntheticWtPath = path.join(baseDir, `repo-token-${pathToken}`)

  try {
    assert.equal(EVENT_INDEX_VERSION, 2, 'EVENT_INDEX_VERSION must be bumped to 2 to invalidate legacy v1 caches')

    appendThreadEvent(
      'th_r202_sec',
      {
        ts: now - 2000,
        turnId: 'turn_r202',
        worktreePath: syntheticWtPath,
        worktreeName: 'repo-r202',
        type: 'step.failed',
        payload: {
          title: 'Path secret check',
          vendor: 'openai',
          agentId: 'codex',
          status: 'failed',
          error: 'clean'
        }
      },
      baseDir
    )

    const evPath = path.join(baseDir, 'th_r202_sec', 'events.jsonl')
    const st = fs.statSync(evPath)
    const indexPath = getCrossThreadEventIndexPath(baseDir)

    // Plant a legacy version: 1 cache containing an unredacted vendor token with matching (mtimeMs, size)
    const legacyV1Cache = {
      version: 1,
      updatedAt: now - 1000,
      threads: {
        th_r202_sec: {
          threadId: 'th_r202_sec',
          mtimeMs: Number(st.mtimeMs),
          size: Number(st.size),
          totalEvents: 1,
          storedEvents: 1,
          maxEntriesPerThread: 500,
          maxReadBytesPerThread: DEFAULT_MAX_READ_BYTES_PER_THREAD,
          lastTs: now - 2000,
          events: [
            {
              seq: 1,
              ts: now - 2000,
              threadId: 'th_r202_sec',
              turnId: 'turn_r202',
              type: 'step.failed',
              worktreePath: syntheticWtPath,
              worktreeName: 'repo-r202',
              agentId: 'codex',
              vendor: `Bearer ${legacyVendorSecret}`,
              pillKey: '',
              title: 'Legacy unredacted',
              status: 'failed',
              errorPreview: '',
              elapsedMs: null
            }
          ]
        }
      }
    }
    fs.writeFileSync(indexPath, `${JSON.stringify(legacyV1Cache)}\n`, { mode: 0o600 })

    // Query must invalidate v1 cache, rebuild from events.jsonl, scrub worktreePath token, and persist version: 2
    const rebuilt = queryCrossThreadEvents({ threadsBaseDir: baseDir })
    assert.equal(rebuilt.ok, true)
    assert.equal(rebuilt.threadsRebuilt, 1, 'legacy v1 cache must trigger full thread rebuild')
    assert.equal(rebuilt.events.length, 1)

    const diskRaw = fs.readFileSync(indexPath, 'utf8')
    const diskObj = JSON.parse(diskRaw)
    assert.equal(diskObj.version, 2)
    assert.equal(JSON.stringify(rebuilt).includes(legacyVendorSecret), false, 'legacy v1 secret must be gone')
    assert.equal(JSON.stringify(rebuilt).includes(pathToken), false, 'worktreePath secret must be redacted in query')
    assert.equal(diskRaw.includes(pathToken), false, 'worktreePath secret must be redacted on disk')
    assert.match(rebuilt.events[0].worktreePath, /REDACTED/, 'worktreePath must contain redaction marker')

    // Also verify isValidCachedEventRecord rejects unredacted worktreePath/vendor even under version: 2
    assert.equal(
      isValidCachedEventRecord({ ...rebuilt.events[0], worktreePath: syntheticWtPath }, 'th_r202_sec'),
      false,
      'unredacted worktreePath in cache must fail strict validation'
    )
    assert.equal(
      isValidCachedEventRecord({ ...rebuilt.events[0], vendor: `Bearer ${legacyVendorSecret}` }, 'th_r202_sec'),
      false,
      'unredacted vendor in cache must fail strict validation'
    )
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('R2-03: changing maxLineBytes invalidates cached thread entry and matches cold query output', () => {
  const baseDir = makeTempDir('v124-r203-linebytes-')
  const now = Date.now()
  const threadDir = path.join(baseDir, 'th_r203_lines')
  const eventsPath = path.join(threadDir, 'events.jsonl')

  try {
    fs.mkdirSync(threadDir, { recursive: true })
    const lines = [
      JSON.stringify({
        seq: 1,
        ts: now - 3000,
        threadId: 'th_r203_lines',
        type: 'step.completed',
        worktreeName: 'repo-r203',
        payload: { title: 'SMALL_LINE_EVENT', status: 'done', agentId: 'codex' }
      }),
      JSON.stringify({
        seq: 2,
        ts: now - 1000,
        threadId: 'th_r203_lines',
        type: 'step.failed',
        worktreeName: 'repo-r203',
        payload: { title: 'MEDIUM_4KB_EVENT', error: 'E'.repeat(3500), agentId: 'codex' }
      })
    ]
    fs.writeFileSync(eventsPath, `${lines.join('\n')}\n`, 'utf8')

    // Cold query with tight maxLineBytes=2048 omits the ~3.7KB line
    const tightCold = queryCrossThreadEvents({ threadsBaseDir: baseDir, maxLineBytes: 2048 })
    assert.equal(tightCold.threadsRebuilt, 1)
    assert.equal(tightCold.totalMatched, 1)
    assert.equal(tightCold.events[0].title, 'SMALL_LINE_EVENT')

    // Same maxLineBytes=2048 hits warm cache
    const tightWarm = queryCrossThreadEvents({ threadsBaseDir: baseDir, maxLineBytes: 2048 })
    assert.equal(tightWarm.threadsRebuilt, 0)
    assert.equal(tightWarm.totalMatched, 1)

    // Relaxing maxLineBytes=16384 MUST invalidate cache and return both events (matching cold query)
    const relaxed = queryCrossThreadEvents({ threadsBaseDir: baseDir, maxLineBytes: 16_384 })
    assert.equal(relaxed.threadsRebuilt, 1, 'changing maxLineBytes must invalidate cached thread entry')
    assert.equal(relaxed.totalMatched, 2)
    assert.ok(relaxed.events.some((e) => e.title === 'MEDIUM_4KB_EVENT'))

    // Tightening back to maxLineBytes=2048 MUST invalidate cache again and omit the 3.7KB line
    const tightenedAgain = queryCrossThreadEvents({ threadsBaseDir: baseDir, maxLineBytes: 2048 })
    assert.equal(tightenedAgain.threadsRebuilt, 1, 'tightening maxLineBytes must invalidate cached thread entry')
    assert.equal(tightenedAgain.totalMatched, 1)
    assert.equal(tightenedAgain.events.some((e) => e.title === 'MEDIUM_4KB_EVENT'), false)
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('R2-04: refreshCrossThreadEventIndexAsync & queryCrossThreadEventsAsync perform 0 synchronous fs calls before promise return and throughout refresh', async () => {
  const baseDir = makeTempDir('v124-r204-async-')
  const now = Date.now()
  try {
    // Single-thread fixture (previously ran cache load + readdir + thread[0] synchronously before returning)
    appendThreadEvent(
      'th_r204_single',
      {
        ts: now - 1000,
        type: 'step.completed',
        worktreeName: 'repo-async',
        payload: { title: 'TRUE_ASYNC_EVENT', status: 'done', agentId: 'claude' }
      },
      baseDir
    )

    const origOpenSync = fs.openSync
    const origReadSync = fs.readSync
    const origReadFileSync = fs.readFileSync
    const origReaddirSync = fs.readdirSync
    const origLstatSync = fs.lstatSync

    let syncFsCalls = 0
    const countCall = (orig) => (...args) => {
      syncFsCalls += 1
      return orig.apply(fs, args)
    }

    fs.openSync = countCall(origOpenSync)
    fs.readSync = countCall(origReadSync)
    fs.readFileSync = countCall(origReadFileSync)
    fs.readdirSync = countCall(origReaddirSync)
    fs.lstatSync = countCall(origLstatSync)

    try {
      const refreshPromise = refreshCrossThreadEventIndexAsync({ threadsBaseDir: baseDir })
      const syncCallsBeforeReturn = syncFsCalls
      assert.equal(syncCallsBeforeReturn, 0, `expected 0 sync fs calls before promise return, got ${syncCallsBeforeReturn}`)

      const refreshed = await refreshPromise
      assert.equal(refreshed.ok, true)
      assert.equal(refreshed.threadsScanned, 1)
      assert.equal(refreshed.threadsRebuilt, 1)
      assert.equal(refreshed.persisted, true)
      assert.equal(syncFsCalls, 0, `expected 0 total sync fs calls during async refresh, got ${syncFsCalls}`)

      const queryPromise = queryCrossThreadEventsAsync({ threadsBaseDir: baseDir })
      assert.equal(syncFsCalls, 0, 'expected 0 sync fs calls before query promise return')
      const queried = await queryPromise
      assert.equal(queried.ok, true)
      assert.equal(queried.threadsScanned, 1)
      assert.equal(queried.threadsRebuilt, 0, 'warm async query should hit persisted v2 cache')
      assert.equal(queried.events[0].title, 'TRUE_ASYNC_EVENT')
      assert.equal(syncFsCalls, 0, 'expected 0 total sync fs calls during warm async query')
    } finally {
      fs.openSync = origOpenSync
      fs.readSync = origReadSync
      fs.readFileSync = origReadFileSync
      fs.readdirSync = origReaddirSync
      fs.lstatSync = origLstatSync
    }
  } finally {
    invalidateThreadEventsCache(null, baseDir)
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})
