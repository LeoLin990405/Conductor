/**
 * tests/v150-meta-backlog-sqcq.test.mjs
 *
 * Comprehensive unit test suite for Conductor v15.0.0 3FS Pillars 1 & 5:
 *   - Pillar 1 (`meta-backlog-store.mjs`): atomic 0600 CAS persistence, symlink refusal,
 *     realpath containment, auto-seeding vs trivial/read-only guard, idempotent DAG upsert
 *     & cycle rejection, chunk state machine + stale lease reclamation, deterministic
 *     termination safety ceilings, and <= 600-char L0 summary formatting.
 *   - Pillar 5 (`sq-cq-loop.mjs`): SQ DAG + file lease + Fast/Long lane scheduling,
 *     CQ transition harvesting (build -> verify, review/research/test -> done, retry -> blocked),
 *     batch refill vs Brain oracle/replan wakeup, and no-progress / safety circuit breakers.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  META_BACKLOG_FILENAME,
  META_BACKLOG_SCHEMA_VERSION,
  autoSeedGoalBacklog,
  evaluateGoalTerminationContract,
  expireStaleLeases,
  formatMetaBacklogL0Summary,
  loadMetaBacklog,
  saveMetaBacklog,
  transitionChunkState,
  upsertChunksToBacklog
} from '../worker/orchestrator/meta-backlog-store.mjs'
import {
  harvestCompletionBatch,
  planSubmissionBatch
} from '../worker/orchestrator/sq-cq-loop.mjs'

function makeTempDir(prefix = 'v150-meta-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSampleBacklog(overrides = {}) {
  const now = 1_750_000_000_000
  return {
    schemaVersion: META_BACKLOG_SCHEMA_VERSION,
    goalId: 'goal_v150_test',
    objective: 'Implement 3FS Meta Backlog + SQ/CQ continuous loop with full unit tests',
    status: 'active',
    metaEpoch: 1,
    mainHead: 'abcdef1234567890',
    createdAt: now,
    updatedAt: now,
    iteration: 0,
    maxIterations: 24,
    maxWallClockMs: 4 * 60 * 60 * 1000,
    quotaFloorPct: 15,
    oracles: [
      {
        id: 'oracle-unit',
        cmd: 'node --test extensions/orca-plugin/tests/v150-meta-backlog-sqcq.test.mjs',
        description: 'Unit tests pass',
        status: 'pending',
        lastCheckedAt: null
      }
    ],
    chunks: [],
    ...overrides
  }
}

test('Pillar 1: atomic 0600 persistence, monotonic metaEpoch, and CAS conflict rejection', (t) => {
  const dir = makeTempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  assert.equal(loadMetaBacklog(dir), null)

  const initial = makeSampleBacklog({
    chunks: [{ id: 'c1', title: 'Core store', role: 'implement', mode: 'build', targetFiles: ['a.mjs'] }]
  })
  const saved1 = saveMetaBacklog(dir, initial, { nowMs: 1_750_000_001_000 })
  assert.equal(saved1.metaEpoch, 1)
  assert.equal(saved1.schemaVersion, 1)

  const filePath = path.join(dir, META_BACKLOG_FILENAME)
  if (process.platform !== 'win32') {
    const mode = fs.statSync(filePath).mode & 0o777
    assert.equal(mode, 0o600, `Expected 0600 file mode, got 0${mode.toString(8)}`)
  }

  // Simulate two concurrent readers loading epoch 1
  const readerA = loadMetaBacklog(dir)
  const readerB = loadMetaBacklog(dir)
  assert.equal(readerA.metaEpoch, 1)
  assert.equal(readerB.metaEpoch, 1)

  // Reader A mutates and saves -> epoch bumps to 2
  readerA.mainHead = '1111111'
  const savedA = saveMetaBacklog(dir, readerA, { nowMs: 1_750_000_002_000 })
  assert.equal(savedA.metaEpoch, 2)

  // Reader B (still on loaded epoch 1) MUST be rejected with CAS conflict
  readerB.mainHead = '2222222'
  assert.throws(
    () => saveMetaBacklog(dir, readerB, { nowMs: 1_750_000_003_000 }),
    (err) => err.code === 'ERR_META_EPOCH_CONFLICT' && err.expectedEpoch === 1 && err.actualEpoch === 2
  )

  // Even if Reader B mutates state in memory (bumping local epoch to 2), its loaded base epoch is 1 -> still rejected!
  transitionChunkState(readerB, 'c1', 'leased', { jobId: 'j_b', agentId: 'codex', nowMs: 1_750_000_003_500 })
  assert.equal(readerB.metaEpoch, 2)
  assert.throws(
    () => saveMetaBacklog(dir, readerB, { nowMs: 1_750_000_004_000 }),
    (err) => err.code === 'ERR_META_EPOCH_CONFLICT'
  )

  // Explicit stale expectedEpoch on a fresh clone is also rejected
  const fresh = loadMetaBacklog(dir)
  assert.equal(fresh.metaEpoch, 2)
  assert.equal(fresh.mainHead, '1111111')
  assert.throws(
    () => saveMetaBacklog(dir, { ...fresh }, { expectedEpoch: 1 }),
    (err) => err.code === 'ERR_META_EPOCH_CONFLICT'
  )

  // Reload + transition + save succeeds cleanly with strictly monotonic epoch 3
  transitionChunkState(fresh, 'c1', 'leased', { jobId: 'j_a', agentId: 'claude', nowMs: 1_750_000_005_000 })
  const saved3 = saveMetaBacklog(dir, fresh, { nowMs: 1_750_000_005_000 })
  assert.equal(saved3.metaEpoch, 3)
  assert.equal(loadMetaBacklog(dir).metaEpoch, 3)
})

test('Pillar 1: symlink refusal on both meta-backlog.json and scratchDir', (t) => {
  const base = makeTempDir('v150-sym-')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  // 1. Symlinked meta-backlog.json inside a normal scratchDir
  const scratchA = path.join(base, 'scratch-a')
  fs.mkdirSync(scratchA, { recursive: true })
  const decoyTarget = path.join(base, 'outside.json')
  fs.writeFileSync(decoyTarget, '{"schemaVersion":1}\n', 'utf8')
  fs.symlinkSync(decoyTarget, path.join(scratchA, META_BACKLOG_FILENAME))

  assert.throws(
    () => loadMetaBacklog(scratchA),
    (err) => err.code === 'ERR_SYMLINK_REFUSED'
  )
  assert.throws(
    () => saveMetaBacklog(scratchA, makeSampleBacklog()),
    (err) => err.code === 'ERR_SYMLINK_REFUSED'
  )

  // 2. Symlinked scratchDir itself
  const realDir = path.join(base, 'real-scratch')
  fs.mkdirSync(realDir, { recursive: true })
  const symDir = path.join(base, 'sym-scratch')
  fs.symlinkSync(realDir, symDir)

  assert.throws(
    () => loadMetaBacklog(symDir),
    (err) => err.code === 'ERR_SYMLINK_REFUSED'
  )
  assert.throws(
    () => saveMetaBacklog(symDir, makeSampleBacklog()),
    (err) => err.code === 'ERR_SYMLINK_REFUSED'
  )
})

test('Pillar 1: autoSeedGoalBacklog seeds multi-step/continuous goals without hijacking trivial or read-only prompts', (t) => {
  const dir = makeTempDir('v150-seed-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const thread = { id: 'th_seed' }

  // Trivial questions & read-only lookups must NEVER be hijacked
  const trivialCases = [
    'hello',
    'what is metaEpoch?',
    '帮我查一下 lane-scheduler.mjs 的代码逻辑',
    'explain how batch-wakeup-barrier works',
    '只读模式下帮我分阶段梳理一下架构，不要修改任何代码'
  ]
  for (const userText of trivialCases) {
    const res = autoSeedGoalBacklog({ thread, userText, scratchDir: dir, mainHead: 'aaa111', nowMs: 1_750_000_010_000 })
    assert.equal(res.seeded, false, `Should NOT auto-seed trivial/read-only prompt: ${userText}`)
    assert.equal(res.backlog, null)
  }
  assert.equal(loadMetaBacklog(dir), null)

  // Multi-step engineering goal with numbered steps & test command auto-seeds cleanly
  const multiStepPrompt = [
    '帮我端到端重构认证模块并持续迭代直到测试全绿：',
    '1. 调研现有 token 刷新流程并定位竞态条件',
    '2. 实现原子锁和重试退避逻辑',
    '3. 编写单元测试并运行 `node --test tests/auth.test.mjs` 验收'
  ].join('\n')

  const seeded = autoSeedGoalBacklog({
    thread,
    userText: multiStepPrompt,
    scratchDir: dir,
    mainHead: 'deadbeef1234',
    nowMs: 1_750_000_020_000
  })
  assert.equal(seeded.seeded, true)
  assert.ok(seeded.backlog)
  assert.equal(seeded.backlog.status, 'active')
  assert.equal(seeded.backlog.mainHead, 'deadbeef1234')
  assert.equal(seeded.backlog.chunks.length, 3)
  assert.equal(seeded.backlog.chunks[0].role, 'research')
  assert.equal(seeded.backlog.chunks[0].mode, 'plan')
  assert.equal(seeded.backlog.chunks[1].role, 'implement')
  assert.equal(seeded.backlog.oracles.length, 1)
  assert.equal(seeded.backlog.oracles[0].cmd, 'node --test tests/auth.test.mjs')
  assert.equal(thread.metaBacklog.goalId, seeded.backlog.goalId)

  // Subsequent call while active updates mainHead without clobbering chunks
  const refreshed = autoSeedGoalBacklog({
    thread,
    userText: '继续',
    scratchDir: dir,
    mainHead: 'cafebabe9999',
    nowMs: 1_750_000_030_000
  })
  assert.equal(refreshed.seeded, false)
  assert.equal(refreshed.updated, true)
  assert.equal(refreshed.backlog.goalId, seeded.backlog.goalId)
  assert.equal(refreshed.backlog.mainHead, 'cafebabe9999')
  assert.equal(refreshed.backlog.chunks.length, 3)
})

test('Pillar 1: upsertChunksToBacklog is idempotent and transactionally rejects DAG cycles', () => {
  const backlog = makeSampleBacklog()
  const ep0 = backlog.metaEpoch

  // Initial diamond DAG insert
  const r1 = upsertChunksToBacklog(
    backlog,
    [
      { id: 'A', title: 'Research', role: 'research', mode: 'plan' },
      { id: 'B', title: 'Impl B', role: 'implement', dependsOn: ['A'], targetFiles: ['./src/b.mjs'] },
      { id: 'C', title: 'Impl C', role: 'implement', dependsOn: ['A'], targetFiles: ['src/c.mjs'] },
      { id: 'D', title: 'Integrate', role: 'implement', dependsOn: ['B', 'C'], targetFiles: ['src/index.mjs'] }
    ],
    { nowMs: 1_750_000_040_000 }
  )
  assert.deepEqual(r1.added, ['A', 'B', 'C', 'D'])
  assert.equal(backlog.metaEpoch, ep0 + 1)
  assert.deepEqual(backlog.chunks.find((c) => c.id === 'B').targetFiles, ['src/b.mjs'])

  // Idempotent re-upsert does not duplicate or bump metaEpoch
  const ep1 = backlog.metaEpoch
  const r2 = upsertChunksToBacklog(
    backlog,
    [{ id: 'B', title: 'Impl B', role: 'implement', dependsOn: ['A'], targetFiles: ['src/b.mjs'] }],
    { nowMs: 1_750_000_041_000 }
  )
  assert.deepEqual(r2.unchanged, ['B'])
  assert.equal(backlog.chunks.length, 4)
  assert.equal(backlog.metaEpoch, ep1)

  // Self-loop cycle rejected without mutating backlog
  assert.throws(
    () => upsertChunksToBacklog(backlog, [{ id: 'E', title: 'Self', dependsOn: ['E'] }]),
    (err) => err.code === 'ERR_CHUNK_DAG_CYCLE'
  )
  assert.equal(backlog.chunks.length, 4)

  // Multi-node cycle (A depends on D while D -> B -> A) rejected transactionally
  assert.throws(
    () => upsertChunksToBacklog(backlog, [{ id: 'A', dependsOn: ['D'] }]),
    (err) => err.code === 'ERR_CHUNK_DAG_CYCLE' && Array.isArray(err.cycle) && err.cycle.length >= 3
  )
  assert.deepEqual(backlog.chunks.find((c) => c.id === 'A').dependsOn, [])
})

test('Pillar 1: transitionChunkState enforces valid transitions, lease fields, and expireStaleLeases reclaims expired leases', () => {
  const t0 = 1_750_000_100_000
  const backlog = makeSampleBacklog()
  upsertChunksToBacklog(backlog, [{ id: 'c1', title: 'Build X', role: 'implement', mode: 'build' }], { nowMs: t0 })

  // Illegal direct jump pending -> verify or pending -> done must throw
  assert.throws(
    () => transitionChunkState(backlog, 'c1', 'verify', { nowMs: t0 + 1000 }),
    (err) => err.code === 'ERR_INVALID_CHUNK_TRANSITION'
  )
  assert.throws(
    () => transitionChunkState(backlog, 'c1', 'done', { nowMs: t0 + 1000 }),
    (err) => err.code === 'ERR_INVALID_CHUNK_TRANSITION'
  )

  // Valid pending -> leased
  const leased = transitionChunkState(backlog, 'c1', 'leased', {
    jobId: 'job_1',
    agentId: 'codex-1',
    leasedAt: t0,
    expiresAt: t0 + 60_000,
    nowMs: t0
  })
  assert.equal(leased.chunk.status, 'leased')
  assert.deepEqual(leased.chunk.lease, {
    jobId: 'job_1',
    agentId: 'codex-1',
    leasedAt: t0,
    expiresAt: t0 + 60_000
  })

  // Not yet expired at t0 + 30s
  assert.equal(expireStaleLeases(backlog, t0 + 30_000).count, 0)

  // Expired at t0 + 61s -> reclaimed cleanly back to pending with lease=null
  const exp = expireStaleLeases(backlog, t0 + 61_000)
  assert.deepEqual(exp.expiredIds, ['c1'])
  assert.equal(backlog.chunks[0].status, 'pending')
  assert.equal(backlog.chunks[0].lease, null)
  assert.equal(backlog.chunks[0].lastError, 'lease_expired')

  // Full happy lifecycle: pending -> leased -> verify -> committed -> done
  transitionChunkState(backlog, 'c1', 'leased', { jobId: 'job_2', agentId: 'claude-1', nowMs: t0 + 70_000 })
  transitionChunkState(backlog, 'c1', 'verify', { commitSha: 'abc1234', outputFile: 'out/c1.md', nowMs: t0 + 80_000 })
  assert.equal(backlog.chunks[0].lease, null)
  assert.equal(backlog.chunks[0].commitSha, 'abc1234')
  transitionChunkState(backlog, 'c1', 'committed', { nowMs: t0 + 90_000 })
  transitionChunkState(backlog, 'c1', 'done', { nowMs: t0 + 100_000 })
  assert.equal(backlog.chunks[0].lastError, null)

  // Done is terminal -> cannot transition out of done
  assert.throws(
    () => transitionChunkState(backlog, 'c1', 'pending', { nowMs: t0 + 110_000 }),
    (err) => err.code === 'ERR_INVALID_CHUNK_TRANSITION'
  )
})

test('Pillar 1: evaluateGoalTerminationContract enforces oracle/chunk continuation and hard safety ceilings', () => {
  const t0 = 1_750_000_200_000
  const backlog = makeSampleBacklog({
    createdAt: t0,
    maxIterations: 10,
    maxWallClockMs: 3_600_000,
    quotaFloorPct: 15,
    chunks: [
      { id: 'c1', title: 'Task 1', status: 'pending', dependsOn: [] },
      { id: 'c2', title: 'Task 2', status: 'pending', dependsOn: ['c1'] }
    ]
  })

  // Pending ready chunk -> MUST NOT stop
  const r1 = evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 10_000 })
  assert.equal(r1.shouldStop, false)
  assert.equal(r1.reason, 'ready_chunks_remaining')
  assert.equal(r1.readyCount, 1)
  assert.equal(r1.remainingCount, 2)

  // Verify chunk -> MUST NOT stop
  backlog.chunks[0].status = 'verify'
  const rVerify = evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 20_000 })
  assert.equal(rVerify.shouldStop, false)
  assert.equal(rVerify.reason, 'chunks_awaiting_verify')

  // All chunks done, oracle still pending -> MUST NOT stop
  backlog.chunks[0].status = 'done'
  backlog.chunks[1].status = 'committed'
  const rOraclePending = evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 30_000 })
  assert.equal(rOraclePending.shouldStop, false)
  assert.equal(rOraclePending.reason, 'oracles_not_passed')
  assert.equal(rOraclePending.oraclesPassed, 0)
  assert.equal(rOraclePending.oraclesTotal, 1)

  // Hard safety ceiling: maxIterations
  backlog.iteration = 10
  assert.equal(
    evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 30_000 }).reason,
    'max_iterations_reached'
  )
  backlog.iteration = 2

  // Hard safety ceiling: maxWallClockMs
  assert.equal(
    evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 3_600_000 }).reason,
    'max_wall_clock_reached'
  )

  // Hard safety ceiling: quotaFloorPct
  assert.equal(
    evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 15, nowMs: t0 + 30_000 }).reason,
    'quota_floor_reached'
  )

  // User paused
  backlog.status = 'paused'
  assert.equal(
    evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 30_000 }).reason,
    'user_paused'
  )
  backlog.status = 'active'

  // All remaining blocked (c1 blocked, c2 depends on c1)
  backlog.chunks[0].status = 'blocked'
  backlog.chunks[1].status = 'pending'
  const rBlocked = evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 80, nowMs: t0 + 30_000 })
  assert.equal(rBlocked.shouldStop, true)
  assert.equal(rBlocked.reason, 'all_remaining_blocked')

  // All chunks done + all oracles passed -> goal_complete (even on final iteration)
  backlog.chunks[0].status = 'done'
  backlog.chunks[1].status = 'done'
  backlog.oracles[0].status = 'pass'
  backlog.iteration = 10
  const rComplete = evaluateGoalTerminationContract({ backlog, remainingQuotaPct: 10, nowMs: t0 + 30_000 })
  assert.equal(rComplete.shouldStop, true)
  assert.equal(rComplete.reason, 'goal_complete')
  assert.equal(rComplete.oraclesPassed, 1)
})

test('Pillar 1: formatMetaBacklogL0Summary stays strictly <= 600 chars even on huge backlogs', () => {
  const hugeChunks = Array.from({ length: 40 }, (_, i) => ({
    id: `chunk_super_long_identifier_${i + 1}`,
    title: 'Very long chunk title describing an intricate subsystem migration '.repeat(3),
    role: i % 2 === 0 ? 'implement' : 'review',
    status: i < 10 ? 'done' : 'pending'
  }))
  const backlog = makeSampleBacklog({
    objective: 'Ultra-long objective '.repeat(30),
    chunks: hugeChunks
  })
  const summary = formatMetaBacklogL0Summary(backlog)
  assert.ok(summary.length > 40)
  assert.ok(summary.length <= 600, `Expected <= 600 chars, got ${summary.length}`)
  assert.match(summary, /META_BACKLOG/)
  assert.match(summary, /10\/40 done/)
})

test('Pillar 5 (SQ): planSubmissionBatch enforces DAG deps, file leases (active + intra-batch), and Fast/Long lane reserve', () => {
  const t0 = 1_750_000_300_000
  const backlog = makeSampleBacklog()
  upsertChunksToBacklog(backlog, [
    { id: 'c_done', title: 'Base', role: 'research', mode: 'plan', status: 'done' },
    { id: 'c_dep_wait', title: 'Needs build', role: 'implement', mode: 'build', dependsOn: ['c_long_1'], targetFiles: ['d.mjs'] },
    { id: 'c_lease_ext', title: 'Hits external lease', role: 'implement', mode: 'build', targetFiles: ['./locked.mjs'] },
    { id: 'c_long_1', title: 'Build 1', role: 'implement', mode: 'build', dependsOn: ['c_done'], targetFiles: ['shared.mjs'] },
    { id: 'c_lease_intra', title: 'Collides intra-batch', role: 'implement', mode: 'build', targetFiles: ['shared.mjs'] },
    { id: 'c_long_2', title: 'Build 2 (lane capped)', role: 'implement', mode: 'build', targetFiles: ['other.mjs'] },
    { id: 'c_fast_1', title: 'Express review', role: 'review', mode: 'plan', targetFiles: ['readonly.mjs'] }
  ])

  // 2 active long workers already running, maxConcurrentWorkers=4, fastLaneReserve=1 -> longCap=3 (only 1 more long slot!)
  const activeTasks = [
    { role: 'implement', mode: 'build' },
    { role: 'debug', mode: 'build' }
  ]
  const activeFileLeases = {
    'locked.mjs': { chunkId: 'other_job', expiresAt: t0 + 60_000 },
    'expired.mjs': { chunkId: 'stale_job', expiresAt: t0 - 1000 }
  }

  const batch = planSubmissionBatch({
    backlog,
    activeTasks,
    activeFileLeases,
    maxConcurrentWorkers: 4,
    fastLaneReserve: 1,
    nowMs: t0
  })

  // c_long_1 takes the 3rd long slot; c_fast_1 takes the reserved fast express slot!
  assert.deepEqual(
    batch.toDispatch.map((c) => c.id),
    ['c_long_1', 'c_fast_1']
  )
  assert.equal(batch.toDispatch[0].lane, 'long')
  assert.equal(batch.toDispatch[1].lane, 'fast')

  // Deferred breakdown is exact
  assert.deepEqual(batch.deferredByDeps.map((d) => d.chunkId), ['c_dep_wait'])
  assert.deepEqual(batch.deferredByLease.map((d) => d.chunkId), ['c_lease_ext', 'c_lease_intra'])
  assert.deepEqual(batch.deferredByLane.map((d) => d.chunkId), ['c_long_2'])
  assert.equal(batch.deferredByLane[0].reason, 'fast_lane_slot_reserved')
})

test('Pillar 5 (CQ): harvestCompletionBatch drives SQ refill, verify/oracle wakeups, retries -> replan, and circuit breaker', () => {
  const t0 = 1_750_000_400_000
  const backlog = makeSampleBacklog({ createdAt: t0 })
  upsertChunksToBacklog(backlog, [
    { id: 'c_research', title: 'Research', role: 'research', mode: 'plan' },
    { id: 'c_build', title: 'Implement feature', role: 'implement', mode: 'build', dependsOn: ['c_research'], targetFiles: ['x.mjs'] },
    { id: 'c_fast_build', title: 'Config tweak', role: 'implement', mode: 'build', verifyRequired: false, targetFiles: ['cfg.mjs'] }
  ])

  // Lease c_research and c_fast_build
  transitionChunkState(backlog, 'c_research', 'leased', { jobId: 'j1', agentId: 'glm', nowMs: t0 })
  transitionChunkState(backlog, 'c_fast_build', 'leased', { jobId: 'j2', agentId: 'codex', nowMs: t0 })

  // Batch 1: research -> done, fast_build (verifyRequired=false) -> done; unlocks c_build -> sq_refill!
  const h1 = harvestCompletionBatch({
    backlog,
    completions: [
      { chunkId: 'c_research', status: 'done', outputFile: 'out/r.md' },
      { chunkId: 'c_fast_build', status: 'done', commitSha: 'sha_cfg' }
    ],
    nowMs: t0 + 5_000
  })
  assert.equal(h1.action, 'sq_refill')
  assert.deepEqual(h1.nextReadyChunks.map((c) => c.id), ['c_build'])
  assert.equal(backlog.chunks.find((c) => c.id === 'c_research').status, 'done')
  assert.equal(backlog.chunks.find((c) => c.id === 'c_fast_build').status, 'done')
  assert.equal(h1.progressed, true)

  // Lease c_build -> fails once (retries 1 < maxRetries 2) -> auto-requeues to pending -> sq_refill!
  transitionChunkState(backlog, 'c_build', 'leased', { jobId: 'j3', agentId: 'claude', nowMs: t0 + 10_000 })
  const hFail1 = harvestCompletionBatch({
    backlog,
    completions: [{ chunkId: 'c_build', status: 'failed', error: 'transient_timeout' }],
    nowMs: t0 + 20_000
  })
  assert.equal(hFail1.action, 'sq_refill')
  assert.equal(backlog.chunks.find((c) => c.id === 'c_build').status, 'pending')
  assert.equal(backlog.chunks.find((c) => c.id === 'c_build').retries, 1)

  // Retry succeeds -> build chunk moves to verify (not done!) -> wake_brain_oracle_verify!
  transitionChunkState(backlog, 'c_build', 'leased', { jobId: 'j4', agentId: 'claude', nowMs: t0 + 25_000 })
  const hBuildDone = harvestCompletionBatch({
    backlog,
    completions: [{ chunkId: 'c_build', status: 'done', commitSha: 'sha_feat' }],
    nowMs: t0 + 35_000
  })
  assert.equal(backlog.chunks.find((c) => c.id === 'c_build').status, 'verify')
  assert.equal(hBuildDone.action, 'wake_brain_oracle_verify')
  assert.equal(hBuildDone.reason, 'chunks_awaiting_verification')

  // Verify approved, but oracle still pending -> wake_brain_oracle_verify!
  const hVerified = harvestCompletionBatch({
    backlog,
    completions: [{ chunkId: 'c_build', status: 'done', verdict: 'APPROVE' }],
    nowMs: t0 + 45_000
  })
  assert.equal(backlog.chunks.find((c) => c.id === 'c_build').status, 'done')
  assert.equal(hVerified.action, 'wake_brain_oracle_verify')
  assert.equal(hVerified.reason, 'oracles_not_passed')

  // Oracle passes -> goal_complete!
  const hComplete = harvestCompletionBatch({
    backlog,
    completions: [{ oracles: [{ id: 'oracle-unit', status: 'pass' }] }],
    nowMs: t0 + 55_000
  })
  assert.equal(hComplete.action, 'goal_complete')
  assert.equal(backlog.status, 'completed')

  // Separate backlog: exhausted retries -> blocked -> wake_brain_replan -> repeated no-progress -> halt_circuit_breaker
  const stuckBacklog = makeSampleBacklog({ createdAt: t0, maxIterations: 10 })
  upsertChunksToBacklog(stuckBacklog, [
    { id: 'c_flaky', title: 'Flaky', role: 'implement', mode: 'build', maxRetries: 1 }
  ])
  transitionChunkState(stuckBacklog, 'c_flaky', 'leased', { jobId: 'jf1', agentId: 'codex', nowMs: t0 })

  const hBlocked = harvestCompletionBatch({
    backlog: stuckBacklog,
    completions: [{ chunkId: 'c_flaky', status: 'failed', error: 'compile_error' }],
    maxNoProgressRounds: 2,
    nowMs: t0 + 1000
  })
  assert.equal(stuckBacklog.chunks[0].status, 'blocked')
  assert.equal(hBlocked.action, 'wake_brain_replan')

  // Two consecutive empty/no-progress harvests trip the no-progress circuit breaker
  const hSpin1 = harvestCompletionBatch({ backlog: stuckBacklog, completions: [], maxNoProgressRounds: 2, nowMs: t0 + 2000 })
  assert.equal(hSpin1.progressed, false)
  assert.equal(hSpin1.noProgressStreak, 1)
  assert.equal(hSpin1.action, 'wake_brain_replan')

  const hSpin2 = harvestCompletionBatch({ backlog: stuckBacklog, completions: [], maxNoProgressRounds: 2, nowMs: t0 + 3000 })
  assert.equal(hSpin2.progressed, false)
  assert.equal(hSpin2.noProgressStreak, 2)
  assert.equal(hSpin2.action, 'halt_circuit_breaker')
  assert.equal(hSpin2.reason, 'no_progress_circuit_breaker')
})

test('Pillar 5 (CQ): quotaFloorPct hard ceiling halts loop immediately', () => {
  const t0 = 1_750_000_500_000
  const backlog = makeSampleBacklog({ createdAt: t0, quotaFloorPct: 20 })
  upsertChunksToBacklog(backlog, [{ id: 'c1', title: 'Work', role: 'research', mode: 'plan' }])
  transitionChunkState(backlog, 'c1', 'leased', { jobId: 'j1', agentId: 'glm', nowMs: t0 })

  const res = harvestCompletionBatch({
    backlog,
    completions: [],
    remainingQuotaPct: 18,
    nowMs: t0 + 1000
  })
  assert.equal(res.action, 'halt_circuit_breaker')
  assert.equal(res.reason, 'quota_floor_reached')
})
