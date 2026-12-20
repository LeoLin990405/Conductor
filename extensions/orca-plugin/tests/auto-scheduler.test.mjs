import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  SUPER_AGENT_ROSTER,
  createSuperAgentManager,
  extractReferenceUrls,
  parseExplicitRoleAssignments,
  parseReviewVerdict,
  planSuperAgentMission
} from '../worker/orchestrator/super-agent.mjs'
import { createAutoScheduler, isScheduleDue } from '../worker/orchestrator/index.mjs'
import { computeStatusBarPayload } from '../worker/main.mjs'

function makeTmpEnv(prefix = 'cond-auto-sched-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const snapshotPath = path.join(dir, 'codexbar-snapshot.json')
  const policyPath = path.join(dir, 'routing-policy.json')
  const storePath = path.join(dir, 'missions.json')
  const schedPath = path.join(dir, 'schedules.json')
  const projectStorePath = path.join(dir, 'project-hub.json')
  const briefsDir = path.join(dir, 'briefs')

  fs.writeFileSync(
    snapshotPath,
    JSON.stringify({
      updated_at: Date.now(),
      providers: [
        { provider: 'codex', windows: [{ role: 'primary', used_percent: 5 }] },
        { provider: 'zai', windows: [{ role: 'primary', used_percent: 10 }] },
        { provider: 'claude', windows: [{ role: 'primary', used_percent: 20 }] },
        { provider: 'minimax', windows: [{ role: 'primary', used_percent: 15 }] }
      ]
    }),
    'utf8'
  )

  return { dir, snapshotPath, policyPath, storePath, schedPath, projectStorePath, briefsDir }
}

function makeFakeOrcaRunner({ failOnAgents = new Set(), statesBySession = new Map() } = {}) {
  let seq = 0
  const launched = []
  const runner = async (args) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'agent installed') {
      return { agents: [{ id: 'codex' }, { id: 'claude' }, { id: 'opencode' }] }
    }
    if (cmd === 'agent models') {
      return { models: [{ id: 'zai/glm-5.2' }, { id: 'minimax/MiniMax-M2.7' }] }
    }
    if (cmd === 'worktree list') {
      return { worktrees: [{ id: 'wt-1', path: '/tmp/repo', displayName: 'repo', branch: 'main' }] }
    }
    if (cmd === 'agent launch') {
      const agentIdx = args.indexOf('--agent')
      const agent = agentIdx >= 0 ? args[agentIdx + 1] : 'unknown'
      const modelIdx = args.indexOf('--model')
      const model = modelIdx >= 0 ? args[modelIdx + 1] : null
      const key = model ? `${agent}:${model}` : agent
      launched.push({ agent, model, key })
      if (failOnAgents.has(agent) || failOnAgents.has(key)) {
        throw new Error(`HTTP 429 rate limit on ${key}`)
      }
      seq += 1
      const sid = `orca_session_id:s-${seq}`
      statesBySession.set(sid, 'working')
      return { sessionId: sid }
    }
    if (cmd === 'agent show') {
      const sid = args[2]
      return { state: statesBySession.get(sid) || 'working' }
    }
    if (cmd === 'agent read') {
      return { messages: [{ role: 'assistant', text: 'Task finished cleanly.' }] }
    }
    return {}
  }
  return { runner, launched, statesBySession }
}

test('concurrency queue caps active workers and drains FIFO when slot frees', async () => {
  const env = makeTmpEnv()
  fs.writeFileSync(
    env.policyPath,
    JSON.stringify({ maxConcurrentWorkers: 1, maxAutoFailoverRetries: 1, autoPaused: false }),
    'utf8'
  )
  const fake = makeFakeOrcaRunner()
  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    memfwRunner: async () => ({ results: [] }),
    orcaRunner: fake.runner
  })
  await mgr.refreshEnvironment(true)

  const m1 = await mgr.startMission({ goal: 'First job', strategy: 'solo', useLlm: false, injectMemfw: false })
  const m2 = await mgr.startMission({ goal: 'Second job', strategy: 'solo', useLlm: false, injectMemfw: false })

  assert.equal(m1.tasks[0].status, 'working')
  assert.equal(m2.tasks[0].status, 'pending')
  assert.equal(mgr.getSnapshot().runningWorkerCount, 1)
  assert.equal(mgr.getSnapshot().queuedTaskCount, 1)

  // Settle first task (simulate elapsed >= 4s & Orca reporting done)
  m1.tasks[0].startedAt = Date.now() - 10_000
  fake.statesBySession.set(m1.tasks[0].orcaSessionId, 'done')

  await mgr.tickMissions()

  assert.equal(m1.status, 'done')
  assert.equal(m2.tasks[0].status, 'working')
  assert.equal(mgr.getSnapshot().runningWorkerCount, 1)
  assert.equal(mgr.getSnapshot().queuedTaskCount, 0)
  mgr.stop()
})

test('auto cross-vendor failover retries on another vendor when first vendor launch fails', async () => {
  const env = makeTmpEnv()
  fs.writeFileSync(
    env.policyPath,
    JSON.stringify({ maxConcurrentWorkers: 2, maxAutoFailoverRetries: 2, autoPaused: false }),
    'utf8'
  )
  // Force codex (highest default priority) to throw HTTP 429 on launch
  const fake = makeFakeOrcaRunner({ failOnAgents: new Set(['codex']) })
  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    memfwRunner: async () => ({ results: [] }),
    orcaRunner: fake.runner
  })
  await mgr.refreshEnvironment(true)

  const m = await mgr.startMission({ goal: 'Build feature with failover', strategy: 'solo', useLlm: false, injectMemfw: false })
  const t = m.tasks[0]

  assert.equal(t.status, 'working')
  assert.equal(t.failoverCount, 1)
  assert.notEqual(t.vendor, 'openai')
  assert.match(t.failoverNote || '', /自动换厂重试 #1/)
  assert.equal(fake.launched.length, 2)
  assert.equal(fake.launched[0].agent, 'codex')
  assert.notEqual(fake.launched[1].agent, 'codex')
  mgr.stop()
})

test('quota circuit breaker trips when all available models are depleted and resets cleanly', async () => {
  const env = makeTmpEnv()
  // Mark every provider 100% used
  fs.writeFileSync(
    env.snapshotPath,
    JSON.stringify({
      updated_at: Date.now(),
      providers: [
        { provider: 'codex', windows: [{ role: 'primary', used_percent: 100 }] },
        { provider: 'zai', windows: [{ role: 'primary', used_percent: 100 }] },
        { provider: 'claude', windows: [{ role: 'primary', used_percent: 100 }] },
        { provider: 'minimax', windows: [{ role: 'primary', used_percent: 100 }] }
      ]
    }),
    'utf8'
  )
  fs.writeFileSync(
    env.policyPath,
    JSON.stringify({ quotaHardStopPct: 95, maxConcurrentWorkers: 2, autoPaused: false }),
    'utf8'
  )

  const breakerEvents = []
  const fake = makeFakeOrcaRunner()
  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    orcaRunner: fake.runner,
    onCircuitBreaker: (b) => breakerEvents.push(b)
  })
  await mgr.refreshEnvironment(true)

  const m = await mgr.startMission({ goal: 'Blocked by depleted quota', strategy: 'solo', useLlm: false, injectMemfw: false })

  assert.equal(m.tasks[0].status, 'pending')
  assert.equal(fake.launched.length, 0)
  assert.equal(mgr.getSnapshot().circuitBreaker.tripped, true)
  assert.equal(breakerEvents.length, 1)

  // Recover codex quota & reset circuit breaker -> queued mission drains automatically
  fs.writeFileSync(
    env.snapshotPath,
    JSON.stringify({
      updated_at: Date.now(),
      providers: [{ provider: 'codex', windows: [{ role: 'primary', used_percent: 10 }] }]
    }),
    'utf8'
  )
  await mgr.resetCircuitBreaker()
  assert.equal(mgr.getSnapshot().circuitBreaker.tripped, false)
  assert.equal(m.tasks[0].status, 'working')
  assert.equal(fake.launched.length, 1)
  mgr.stop()
})

test('isScheduleDue handles daily wall-clock and interval rules accurately', () => {
  const daily = { enabled: true, kind: 'daily', dailyAt: '09:30', lastRunDay: null }
  const before = new Date(2026, 11, 14, 9, 15, 0)
  const atTime = new Date(2026, 11, 14, 9, 30, 0)
  const alreadyRan = { ...daily, lastRunDay: '2026-12-14' }
  const nextDay = new Date(2026, 11, 15, 9, 35, 0)

  assert.equal(isScheduleDue(daily, before), false)
  assert.equal(isScheduleDue(daily, atTime), true)
  assert.equal(isScheduleDue(alreadyRan, atTime), false)
  assert.equal(isScheduleDue(alreadyRan, nextDay), true)

  const interval = { enabled: true, kind: 'interval', intervalMin: 30, lastRunAt: null }
  assert.equal(isScheduleDue(interval, atTime), true)
  const recent = { ...interval, lastRunAt: atTime.getTime() - 10 * 60_000 }
  assert.equal(isScheduleDue(recent, atTime), false)
  const elapsed = { ...interval, lastRunAt: atTime.getTime() - 31 * 60_000 }
  assert.equal(isScheduleDue(elapsed, atTime), true)
})

test('hardened scheduler enforces global pause, re-entrancy lock, stale-lock recovery, and visible error', async () => {
  const env = makeTmpEnv()
  const fake = makeFakeOrcaRunner()
  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    memfwRunner: async () => ({ results: [] }),
    orcaRunner: fake.runner
  })
  await mgr.refreshEnvironment(true)

  const notifications = []
  const sched = createAutoScheduler({
    superAgent: mgr,
    storePath: env.schedPath,
    onNotify: (title, body) => notifications.push({ title, body })
  })

  const added = sched.addSchedule({
    name: 'Nightly QA',
    goal: 'Run unit tests',
    kind: 'interval',
    intervalMin: 10,
    strategy: 'solo'
  })
  const sid = added.schedule.id

  // Global pause blocks ticks
  await mgr.updateRoutingPolicy({ autoPaused: true })
  const pausedTick = await sched.tick({ now: new Date(2026, 11, 14, 10, 0, 0) })
  assert.equal(pausedTick.skipped, true)
  assert.equal(pausedTick.reason, 'auto_paused')
  assert.equal(fake.launched.length, 0)

  // Resume -> schedule fires once
  await mgr.updateRoutingPolicy({ autoPaused: false })
  const t1 = new Date(2026, 11, 14, 10, 0, 0)
  const firstTick = await sched.tick({ now: t1 })
  assert.deepEqual(firstTick.firedSchedules, [sid])
  assert.equal(fake.launched.length, 1)

  // Re-entrancy lock: even 20 minutes later, while activeMissionId is still running, skip re-fire
  const reentrant = await sched.runScheduleNow(sid, { now: new Date(t1.getTime() + 20 * 60_000) })
  assert.equal(reentrant.skipped, true)
  assert.equal(reentrant.reason, 'previous_run_still_active')

  // Stale-lock cleanup: finish active mission -> next due tick clears lock and fires again
  const activeMission = mgr.getSnapshot().missions[0]
  mgr.cancelMission(activeMission.id)
  const t2 = new Date(t1.getTime() + 15 * 60_000)
  const secondTick = await sched.tick({ now: t2 })
  assert.deepEqual(secondTick.firedSchedules, [sid])
  assert.equal(fake.launched.length, 2)
  assert.ok(notifications.length >= 2)

  // Fault visibility: schedule launch failure records visible lastError
  const brokenMgr = {
    getSnapshot: () => ({ policy: { autoPaused: false }, missions: [] }),
    startMission: async () => {
      throw new Error('orca daemon unreachable')
    }
  }
  const faultNotifs = []
  const faultSched = createAutoScheduler({
    superAgent: brokenMgr,
    storePath: path.join(env.dir, 'fault-sched.json'),
    onNotify: (title, body) => faultNotifs.push({ title, body })
  })
  const fAdd = faultSched.addSchedule({ name: 'Broken Job', goal: 'Will fail', kind: 'interval', intervalMin: 5 })
  const fRes = await faultSched.runScheduleNow(fAdd.schedule.id)
  assert.equal(fRes.ok, false)
  assert.match(fRes.error, /orca daemon unreachable/)
  assert.equal(faultSched.getSnapshot().schedules[0].lastStatus, 'failed')
  assert.match(faultSched.getSnapshot().schedules[0].lastError, /orca daemon unreachable/)
  assert.equal(faultNotifs.length, 1)

  sched.stop()
  faultSched.stop()
  mgr.stop()
})

test('Blurt #auto intake is idempotent by UID and surfaces DB errors visibly', async () => {
  const env = makeTmpEnv()
  const fake = makeFakeOrcaRunner()
  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    memfwRunner: async () => ({ results: [] }),
    orcaRunner: fake.runner
  })
  await mgr.refreshEnvironment(true)

  let pollerMode = 'ok'
  const sched = createAutoScheduler({
    superAgent: mgr,
    storePath: env.schedPath,
    blurtPoller: async () => {
      if (pollerMode === 'busy') {
        return { ok: false, available: true, items: [], error: 'SQLITE_BUSY: database is locked' }
      }
      return {
        ok: true,
        available: true,
        items: [{ uid: 'blurt-uid-42', title: 'Fix header alignment #auto', summary: 'Sidebar polish' }],
        error: null
      }
    }
  })

  sched.updateBlurtAuto({ enabled: true, tag: '#auto' })

  // Tick 1: ingests blurt-uid-42 once
  const r1 = await sched.tick()
  assert.equal(r1.ingestedBlurt.length, 1)
  assert.equal(r1.ingestedBlurt[0].uid, 'blurt-uid-42')
  assert.equal(sched.getSnapshot().ingestedBlurtCount, 1)

  // Tick 2: same UID returned -> strictly idempotent, zero duplicate missions
  const r2 = await sched.tick()
  assert.equal(r2.ingestedBlurt.length, 0)
  assert.equal(sched.getSnapshot().ingestedBlurtCount, 1)

  // Fault path: SQLITE_BUSY surfaces visible lastBlurtError
  pollerMode = 'busy'
  await sched.tick()
  assert.match(sched.getSnapshot().lastBlurtError || '', /SQLITE_BUSY/)

  sched.stop()
  mgr.stop()
})

test('parseReviewVerdict parses explicit VERDICT lines and Chinese/English fallbacks', () => {
  assert.equal(parseReviewVerdict('All tests pass.\nVERDICT: APPROVE'), 'approved')
  assert.equal(parseReviewVerdict('Missing null check.\nVERDICT: CHANGES_REQUESTED'), 'changes_requested')
  assert.equal(parseReviewVerdict('发现存在阻塞问题，需回炉修改后再提交'), 'changes_requested')
  assert.equal(parseReviewVerdict('全部测试通过，验收通过。'), 'approved')
  assert.equal(parseReviewVerdict('Summary of files inspected.'), 'unknown')
})

test('cross-vendor review rejection triggers bounded auto remediation loop and respects maxAutoRemediateRounds', async () => {
  const env = makeTmpEnv()
  fs.writeFileSync(
    env.policyPath,
    JSON.stringify({
      maxConcurrentWorkers: 2,
      autoPaused: false,
      autoFixOnReviewReject: true,
      maxAutoRemediateRounds: 1,
      enforceCrossVendorReview: true
    }),
    'utf8'
  )

  let seq = 0
  const statesBySession = new Map()
  const repliesBySession = new Map()
  const runner = async (args) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'agent installed') return { agents: [{ id: 'codex' }, { id: 'claude' }, { id: 'opencode' }] }
    if (cmd === 'agent models') return { models: [{ id: 'zai/glm-5.2' }] }
    if (cmd === 'worktree list') return { worktrees: [{ id: 'wt-1', path: '/tmp/repo', displayName: 'repo', branch: 'main' }] }
    if (cmd === 'agent launch') {
      seq += 1
      const sid = `orca_session_id:rem-${seq}`
      statesBySession.set(sid, 'working')
      return { sessionId: sid }
    }
    if (cmd === 'agent show') return { state: statesBySession.get(args[2]) || 'working' }
    if (cmd === 'agent read') return { messages: [{ role: 'assistant', text: repliesBySession.get(args[2]) || 'Done' }] }
    return {}
  }

  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    memfwRunner: async () => ({ results: [] }),
    orcaRunner: runner
  })
  await mgr.refreshEnvironment(true)

  const m = await mgr.startMission({ goal: 'Add auth guard', strategy: 'build-review', useLlm: false, injectMemfw: false })
  assert.equal(m.tasks.length, 2)

  // Complete t1 (implement) -> launches t2 (review)
  m.tasks[0].startedAt = Date.now() - 10_000
  statesBySession.set(m.tasks[0].orcaSessionId, 'done')
  await mgr.tickMissions()
  assert.equal(m.tasks[1].status, 'working')

  // Complete t2 (review) with CHANGES_REQUESTED -> auto-appends fix_r1 + rev_r1 and launches fix_r1!
  m.tasks[1].startedAt = Date.now() - 10_000
  repliesBySession.set(m.tasks[1].orcaSessionId, 'Missing boundary test.\nVERDICT: CHANGES_REQUESTED')
  statesBySession.set(m.tasks[1].orcaSessionId, 'done')
  await mgr.tickMissions()

  assert.equal(m.tasks[1].reviewVerdict, 'changes_requested')
  assert.equal(m.remediateRounds, 1)
  assert.equal(m.tasks.length, 4)
  assert.equal(m.tasks[2].key, 'fix_r1')
  assert.equal(m.tasks[2].status, 'working')
  assert.equal(m.tasks[3].key, 'rev_r1')
  assert.notEqual(m.tasks[3].vendor, m.tasks[2].vendor)

  // Complete fix_r1 and rev_r1 (even if rev_r1 rejects again, maxAutoRemediateRounds=1 stops infinite loop)
  m.tasks[2].startedAt = Date.now() - 10_000
  statesBySession.set(m.tasks[2].orcaSessionId, 'done')
  await mgr.tickMissions()
  assert.equal(m.tasks[3].status, 'working')

  m.tasks[3].startedAt = Date.now() - 10_000
  repliesBySession.set(m.tasks[3].orcaSessionId, 'Still missing one case.\nVERDICT: CHANGES_REQUESTED')
  statesBySession.set(m.tasks[3].orcaSessionId, 'done')
  await mgr.tickMissions()

  assert.equal(m.tasks.length, 4) // bounded: did NOT spawn round 2!
  assert.equal(m.status, 'done')
  assert.equal(m.reviewVerdict, 'changes_requested')
  mgr.stop()
})

test('Blurt dispatch failure enters dead-letter queue and supports 1-click retry or dismiss', async () => {
  const env = makeTmpEnv()
  let shouldThrow = true
  const startedGoals = []
  const fakeMgr = {
    getSnapshot: () => ({ policy: { autoPaused: false }, missions: [] }),
    startMission: async (opts) => {
      if (shouldThrow) throw new Error('transient launch error')
      startedGoals.push(opts.goal)
      return { id: 'msn_retry_ok', summary: 'ok' }
    }
  }

  const sched = createAutoScheduler({
    superAgent: fakeMgr,
    storePath: env.schedPath,
    blurtPoller: async () => ({
      ok: true,
      available: true,
      items: [{ uid: 'blurt-fail-1', title: 'Fix CSS #auto', summary: 'Dark mode contrast' }],
      error: null
    })
  })
  sched.updateBlurtAuto({ enabled: true })

  // Tick 1: fails -> recorded in failedBlurtItems AND uid stays in ingestedBlurtUids (no storm)
  await sched.tick()
  assert.equal(sched.getSnapshot().failedBlurtItems.length, 1)
  assert.equal(sched.getSnapshot().ingestedBlurtCount, 1)

  // Tick 2: does NOT re-attempt automatically
  await sched.tick()
  assert.equal(startedGoals.length, 0)

  // Manual 1-click retry succeeds and clears dead-letter queue
  shouldThrow = false
  const retryRes = await sched.retryFailedBlurt('blurt-fail-1')
  assert.equal(retryRes.ok, true)
  assert.equal(startedGoals.length, 1)
  assert.equal(sched.getSnapshot().failedBlurtItems.length, 0)
  assert.equal(sched.getSnapshot().lastBlurtError, null)

  sched.stop()
})

test('parallel mission isolates secondary root worktree, captures diffStat for review, and attaches PR references', async () => {
  const env = makeTmpEnv()
  fs.writeFileSync(
    env.policyPath,
    JSON.stringify({ maxConcurrentWorkers: 3, autoPaused: false, isolateParallelWorktrees: true }),
    'utf8'
  )

  let seq = 0
  const statesBySession = new Map()
  const promptsBySession = new Map()
  const createdWorktrees = []
  const attachedRefs = []
  const runner = async (args) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'agent installed') return { agents: [{ id: 'codex' }, { id: 'claude' }, { id: 'opencode' }] }
    if (cmd === 'agent models') return { models: [{ id: 'zai/glm-5.2' }, { id: 'minimax/MiniMax-M2.7' }] }
    if (cmd === 'worktree list') return { worktrees: [{ id: 'wt-main', path: '/tmp/repo', displayName: 'repo', branch: 'main' }] }
    if (cmd === 'worktree create') {
      const nameIdx = args.indexOf('--name')
      const name = nameIdx >= 0 ? args[nameIdx + 1] : 'iso'
      createdWorktrees.push(name)
      return { worktree: { id: 'wt-iso-2', path: `/tmp/wt/${name}` } }
    }
    if (cmd === 'agent launch') {
      seq += 1
      const sid = `orca_session_id:par-${seq}`
      const pIdx = args.indexOf('--prompt')
      promptsBySession.set(sid, pIdx >= 0 ? args[pIdx + 1] : '')
      statesBySession.set(sid, 'working')
      return { sessionId: sid }
    }
    if (cmd === 'agent show') return { state: statesBySession.get(args[2]) || 'working' }
    if (cmd === 'agent read') {
      return {
        messages: [
          { role: 'assistant', text: 'Opened PR https://github.com/example/conductor/pull/203 with tests.' }
        ]
      }
    }
    if (cmd === 'reference add') {
      attachedRefs.push(args[2])
      return { ok: true }
    }
    return {}
  }

  const mgr = createSuperAgentManager({
    storePath: env.storePath,
    snapshotPath: env.snapshotPath,
    policyPath: env.policyPath,
    projectStorePath: env.projectStorePath,
    briefsDir: env.briefsDir,
    memfwRunner: async () => ({ results: [] }),
    diffCapturer: async (dir) => ` src/app.py | 12 +++++++-----\n 1 file changed (${dir})`,
    orcaRunner: runner
  })
  await mgr.refreshEnvironment(true)

  const m = await mgr.startMission({ goal: 'Parallel build & check', strategy: 'parallel', useLlm: false, injectMemfw: false })
  assert.equal(m.tasks.length, 3)
  assert.equal(createdWorktrees.length, 1)
  assert.equal(m.tasks[0].isolatedWorktreePath || null, null)
  assert.match(m.tasks[1].isolatedWorktreePath || '', /\/tmp\/wt\/sa-/)

  // Settle both root tasks -> captures diffStat, attaches PR ref, and injects diffStat into t3 review prompt
  m.tasks[0].startedAt = Date.now() - 10_000
  m.tasks[1].startedAt = Date.now() - 10_000
  statesBySession.set(m.tasks[0].orcaSessionId, 'done')
  statesBySession.set(m.tasks[1].orcaSessionId, 'done')
  await mgr.tickMissions()

  assert.match(m.tasks[0].diffStat || '', /src\/app\.py/)
  assert.deepEqual(m.tasks[0].referenceUrls, ['https://github.com/example/conductor/pull/203'])
  assert.ok(attachedRefs.includes('https://github.com/example/conductor/pull/203'))
  assert.equal(m.tasks[2].status, 'working')
  assert.match(promptsBySession.get(m.tasks[2].orcaSessionId) || '', /src\/app\.py/)

  assert.deepEqual(
    extractReferenceUrls('See https://github.com/a/b/pull/1 and https://github.com/a/b/issues/2 and https://github.com/a/b/pull/1'),
    ['https://github.com/a/b/pull/1', 'https://github.com/a/b/issues/2']
  )
  mgr.stop()
})

test('computeStatusBarPayload reflects live circuit breaker, pause, active/queued, and Blurt dead-letter states', () => {
  assert.equal(computeStatusBarPayload({ superAgentStatus: { breakerTripped: true, breakerReason: 'empty' } }).text, 'Super 熔断!')
  assert.equal(computeStatusBarPayload({ superAgentStatus: { autoPaused: true, queuedTasks: 2 } }).text, 'Super 已暂停')
  assert.equal(computeStatusBarPayload({ superAgentStatus: { runningWorkers: 2, queuedTasks: 1 } }).text, 'Super 2跑·1队')
  assert.equal(computeStatusBarPayload({ superAgentStatus: { failedBlurtCount: 3 } }).text, 'Super 死信 3')
  assert.equal(computeStatusBarPayload({ superAgentStatus: {} }).text, 'Super-Agent')
})

test('parseExplicitRoleAssignments extracts Chinese/English model-role bindings and blocks manus-research from coding', async () => {
  assert.deepEqual(parseExplicitRoleAssignments('让 Step-5 设计方案、Codex 写代码、Kimi 跨厂复核'), {
    architect: 'step-5',
    implement: 'codex',
    review: 'kimi-k31'
  })
  assert.deepEqual(parseExplicitRoleAssignments('use DeepSeek to debug root cause and Claude to review'), {
    debug: 'dsh',
    review: 'claude'
  })
  // Safety guardrail: manus-research can only bind research, never implement
  assert.deepEqual(parseExplicitRoleAssignments('让 Manus 调研竞品，Manus 写代码'), {
    research: 'manus-research'
  })
  assert.deepEqual(parseExplicitRoleAssignments('用 Claude 帮我润色 README'), {
    implement: 'claude'
  })

  // End-to-end planSuperAgentMission builds exact 3-step architect -> implement -> review DAG
  const healthyRoster = SUPER_AGENT_ROSTER.map((a) => ({ ...a, available: true, depleted: false, remainingPct: 90, score: 90 }))
  const draft = await planSuperAgentMission({
    goal: '让 Step-5 设计方案、Codex 写代码、Kimi 跨厂复核',
    strategy: 'auto',
    rosterItems: healthyRoster,
    useLlm: false
  })
  assert.equal(draft.tasks.length, 3)
  assert.equal(draft.tasks[0].role, 'architect')
  assert.equal(draft.tasks[0].agentId, 'step-5')
  assert.equal(draft.tasks[1].role, 'implement')
  assert.equal(draft.tasks[1].agentId, 'codex')
  assert.equal(draft.tasks[2].role, 'review')
  assert.equal(draft.tasks[2].agentId, 'kimi-k31')
  assert.match(draft.summary, /点将配队/)
})
