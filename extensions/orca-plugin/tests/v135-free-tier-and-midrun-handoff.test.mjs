import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildModelEffortArms,
  routeWithBudgetUtility,
  scoreWithLocalBandit
} from '../worker/decision/index.mjs'
import {
  MAX_MIDRUN_HANDOFF_RELAYS,
  buildMidRunHandoffPacket,
  buildQuotaAwareRoster,
  captureWorktreeCheckpointSync,
  classifyInterruptionReason,
  handleMidRunHandoffRelay,
  isFreeTierPlanLabel,
  loadRoutingPolicy,
  parseSaWorkerCommandSpec,
  pickBestAgent,
  readQuotaMap,
  saveRoutingPolicy,
  schedulePostRestartRecovery,
  stripPriorMidRunHandoffHeader
} from '../worker/orchestrator/index.mjs'

// ── Part 1: Free-Tier Vendor Detection & Lowest-Priority Routing ──────────────

test('v13.5 free-tier plans (CodexBar plan_tier + policy freeTierVendors) demote to lowest-priority fallback', () => {
  assert.equal(isFreeTierPlanLabel('free'), true)
  assert.equal(isFreeTierPlanLabel('Grok Free Tier'), true)
  assert.equal(isFreeTierPlanLabel('免费版'), true)
  assert.equal(isFreeTierPlanLabel('Pro Plus'), false)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-freetier-'))
  try {
    const snapPath = path.join(tmpDir, 'codexbar-snapshot.json')
    fs.writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        providers: [
          { provider: 'grok', plan_tier: 'free', windows: [{ role: 'primary', used_percent: 5 }] },
          { provider: 'claude', windows: [{ role: 'primary', used_percent: 40 }] },
          { provider: 'zai', windows: [{ role: 'primary', used_percent: 30 }] }
        ]
      }),
      'utf8'
    )

    const { map } = readQuotaMap(snapPath)
    assert.equal(map.get('grok')?.isFreeTier, true)
    assert.equal(map.get('claude')?.isFreeTier, false)

    // Policy persistence round-trip for freeTierVendors
    const policyPath = path.join(tmpDir, 'routing-policy.json')
    const saved = saveRoutingPolicy({ freeTierVendors: ['xai'] }, policyPath)
    assert.deepEqual(saved.freeTierVendors, ['xai'])
    assert.deepEqual(loadRoutingPolicy(policyPath).freeTierVendors, ['xai'])

    const { items } = buildQuotaAwareRoster({
      installedAgentIds: ['grok', 'claude', 'zcode'],
      snapshotPath: snapPath,
      policy: saved
    })
    const grokItem = items.find((x) => x.id === 'grok')
    const claudeItem = items.find((x) => x.id === 'claude')
    assert.equal(grokItem?.isFreeTier, true)
    assert.equal(claudeItem?.isFreeTier, false)

    // 1. pickBestAgent prefers paid/primary over 95%-quota free-tier Grok even on research
    const picked = pickBestAgent(items, { role: 'research', policy: saved })
    assert.notEqual(picked?.id, 'grok')

    // 2. budget-router masks free-tier when healthy paid alternatives exist
    const miniRoster = [
      { id: 'grok', label: 'Grok', vendor: 'xai', available: true, depleted: false, isFreeTier: true, remainingPct: 100, roles: ['research', 'implement'] },
      { id: 'glm-53', label: 'GLM', vendor: 'zhipu', available: true, depleted: false, isFreeTier: false, remainingPct: 60, roles: ['research', 'implement'] }
    ]
    const { arms, maskedUnhealthyAgents } = buildModelEffortArms({ roster: miniRoster, role: 'research' })
    assert.ok(!arms.some((a) => a.agentId === 'grok'))
    assert.ok(maskedUnhealthyAgents.some((m) => m.agentId === 'grok' && m.reason === 'free_tier_demoted'))

    const routed = routeWithBudgetUtility({ roster: miniRoster, role: 'research' })
    assert.equal(routed.chosen?.agentId, 'glm-53')

    // 3. local-bandit also excludes free-tier when paid alternatives exist
    const bandit = scoreWithLocalBandit({ roster: miniRoster, role: 'research' })
    assert.equal(bandit.chosen?.agentId, 'glm-53')

    // 4. Last-resort fallback: if ALL paid vendors are depleted/excluded, free-tier Grok steps in cleanly!
    const onlyFreeRoster = [
      { id: 'grok', label: 'Grok', vendor: 'xai', available: true, depleted: false, isFreeTier: true, remainingPct: 95, roles: ['research', 'implement'] },
      { id: 'glm-53', label: 'GLM', vendor: 'zhipu', available: true, depleted: true, isFreeTier: false, remainingPct: 0, roles: ['research', 'implement'] }
    ]
    const fallbackRouted = routeWithBudgetUtility({ roster: onlyFreeRoster, role: 'research' })
    assert.equal(fallbackRouted.chosen?.agentId, 'grok')
    const fallbackPicked = pickBestAgent(onlyFreeRoster, { role: 'research', policy: saved })
    assert.equal(fallbackPicked?.id, 'grok')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ── Part 2: Mid-Run Timeout & Quota-Exhaustion Checkpoint Handoff ─────────────

test('v13.5 buildMidRunHandoffPacket captures real git worktree checkpoint, redacts secrets, and avoids header stacking', () => {
  assert.equal(classifyInterruptionReason("You've reached your free usage limit"), 'quota_exhausted')
  assert.equal(classifyInterruptionReason('Process timed out after 1800s', { timedOut: true }), 'timeout')
  assert.equal(classifyInterruptionReason('idle stall watchdog', { isStall: true }), 'stall')
  assert.equal(classifyInterruptionReason('AssertionError: expected 1 to equal 2'), 'runtime_error')

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-handoff-git-'))
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
    const beforeHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    // Simulate partial work by interrupted worker: 1 new commit + 1 dirty modified file
    fs.writeFileSync(path.join(repoDir, 'part1.mjs'), 'export const done = true\n', 'utf8')
    execFileSync('git', ['add', 'part1.mjs'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'wip: part 1'], { cwd: repoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 2\n', 'utf8')

    const wt = captureWorktreeCheckpointSync(repoDir, { beforeHead })
    assert.equal(wt.isGitRepo, true)
    assert.equal(wt.newCommits.length, 1)
    assert.ok(wt.dirtyFiles.some((f) => f.includes('app.mjs')))

    const packet = buildMidRunHandoffPacket({
      jobId: 'job_grok_1',
      title: '实现核心模块',
      role: 'implement',
      mode: 'build',
      prevAgentId: 'grok',
      prevAgentLabel: 'Grok',
      prevVendor: 'xai',
      reason: 'quota_exhausted',
      error: 'quota exceeded with token=sk-secretvalue1234567890',
      elapsedSec: 420,
      cwd: repoDir,
      beforeHead,
      partialOutput: '已完成 part1.mjs；接下来需更新 app.mjs。Bearer secretTokenValue999999\n[sa-worker:provenance] {"x":1}',
      relayAttempt: 1
    })
    assert.match(packet.promptBlock, /MID-RUN CHECKPOINT HANDOFF/)
    assert.match(packet.promptBlock, /wip: part 1/)
    assert.match(packet.promptBlock, /app\.mjs/)
    assert.match(packet.promptBlock, /先核验再续做/)
    assert.doesNotMatch(packet.promptBlock, /sk-secretvalue/)
    assert.doesNotMatch(packet.promptBlock, /secretTokenValue/)
    assert.doesNotMatch(packet.promptBlock, /\[sa-worker:provenance\]/)

    // Stripping prior header prevents stacking on hop 2
    const stacked = `${packet.promptBlock}\n\n---\n### 原始任务要求\n真正的原始任务描述`
    assert.equal(stripPriorMidRunHandoffHeader(stacked), '真正的原始任务描述')
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test('v13.5 handleMidRunHandoffRelay persists 0600 handoff artifact, relays to another vendor, and enforces relay cap', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-relay-'))
  try {
    const scratchDir = path.join(tmpDir, 'scratch')
    const events = []
    const dispatched = []
    const thread = { id: 'st_relay_1', messages: [] }

    const res1 = await handleMidRunHandoffRelay({
      liveThread: thread,
      job: {
        id: 'job_timeout_1',
        turnId: 'm_a_1',
        startedAt: Date.now() - 1800_000,
        command: "sa-worker --agent grok --role implement --mode build --effort medium -- '实现新接口并补齐单测'",
        pill: {
          title: '实现新接口',
          agentId: 'grok',
          agentLabel: 'Grok',
          vendor: 'xai',
          execMode: 'build',
          outputFilePath: path.join(scratchDir, 'impl.md'),
          error: 'Process timed out after 1800s'
        }
      },
      res: { ok: false, timedOut: true, error: 'Process timed out after 1800s', output: '已完成 60% 接口重构' },
      isStallWakeup: true,
      worktreeInfo: { path: tmpDir, displayName: 'demo' },
      brain: { id: 'deepseek-flash', label: 'DeepSeek' },
      hostId: 'm5',
      policy: { autonomousDelivery: true },
      scratchDir,
      threadsBaseDir: tmpDir,
      parseCommandSpecFn: parseSaWorkerCommandSpec,
      dispatchAutoWaveFn: async ({ wave }) => {
        dispatched.push(wave.workers[0])
        return { ok: true, dispatched: true, spawnedJobIds: ['job_relay_2'] }
      },
      activeAborts: new Map(),
      recordThreadEvent: (_tid, ev) => events.push(ev),
      persistAndNotify: () => {}
    })

    assert.equal(res1.handled, true)
    assert.equal(res1.action, 'handoff_relay_dispatched')
    assert.ok(res1.handoffPath && fs.existsSync(res1.handoffPath))
    assert.equal(fs.statSync(res1.handoffPath).mode & 0o777, 0o600)
    assert.ok(dispatched[0].excludeVendors.includes('xai'))
    assert.match(dispatched[0].brief, /MID-RUN CHECKPOINT HANDOFF/)
    assert.match(dispatched[0].brief, /实现新接口并补齐单测/)
    assert.ok(events.some((e) => e.type === 'worker.handoff_created'))
    assert.ok(events.some((e) => e.type === 'worker.handoff_dispatched'))

    // Relay cap reached -> persists handoff artifact cleanly without infinite loop
    const resCapped = await handleMidRunHandoffRelay({
      liveThread: thread,
      job: {
        id: 'job_timeout_3',
        command: "sa-worker --agent claude --role implement --mode build -- '实现新接口'",
        handoffRelay: { relayAttempt: MAX_MIDRUN_HANDOFF_RELAYS, triedVendors: ['xai', 'zhipu'] },
        pill: { title: '实现新接口', agentId: 'claude', vendor: 'anthropic', error: 'timed out' }
      },
      res: { ok: false, timedOut: true, error: 'timed out' },
      worktreeInfo: { path: tmpDir, displayName: 'demo' },
      policy: { autonomousDelivery: true },
      scratchDir,
      threadsBaseDir: tmpDir,
      parseCommandSpecFn: parseSaWorkerCommandSpec,
      dispatchAutoWaveFn: async () => {
        throw new Error('must NOT dispatch past MAX_MIDRUN_HANDOFF_RELAYS')
      },
      recordThreadEvent: (_tid, ev) => events.push(ev)
    })
    assert.equal(resCapped.handled, false)
    assert.equal(resCapped.action, 'relay_cap_reached')
    assert.ok(resCapped.handoffPath && fs.existsSync(resCapped.handoffPath))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v13.5.1 schedulePostRestartRecovery settles stale working pills, writes handoffs, and triggers 1 consolidated recovery wakeup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-restart-rec-'))
  try {
    const now = Date.now()
    const recentThread = {
      id: 'st_rec_1',
      title: '活跃迭代会话',
      worktreePath: tmpDir,
      worktreeName: 'demo',
      updatedAt: now - 60_000,
      messages: [
        {
          id: 'm_a_1',
          role: 'assistant',
          delegations: [
            { jobId: 'job_r1', key: 'fh_1', status: 'working', agentId: 'claude', title: '合入W1并push', execMode: 'build' },
            { jobId: 'job_r2', key: 'fh_2', status: 'working', agentId: 'step-5', title: '修M2两个P1', execMode: 'build' }
          ]
        }
      ]
    }
    const oldThread = {
      id: 'st_old_1',
      title: '三天前旧会话',
      worktreePath: tmpDir,
      worktreeName: 'demo',
      updatedAt: now - 72 * 3600 * 1000,
      messages: [
        {
          id: 'm_old_1',
          role: 'assistant',
          delegations: [{ jobId: 'job_old', key: 'fh_1', status: 'working', agentId: 'glm-53', title: '旧任务' }]
        }
      ]
    }
    const events = []
    const woke = []
    let persisted = 0

    const res = schedulePostRestartRecovery({
      recoveredByThread: {
        st_rec_1: [
          { jobId: 'job_r1', turnId: 'm_a_1', pillKey: 'fh_1', agentId: 'claude', title: '合入W1并push' },
          { jobId: 'job_r2', turnId: 'm_a_1', pillKey: 'fh_2', agentId: 'step-5', title: '修M2两个P1' }
        ],
        st_old_1: [{ jobId: 'job_old', turnId: 'm_old_1', pillKey: 'fh_1', agentId: 'glm-53', title: '旧任务' }]
      },
      threads: [recentThread, oldThread],
      threadsBaseDir: tmpDir,
      superAgent: { getSnapshot: () => ({ policy: { autonomousDelivery: true, autoPaused: false } }) },
      isStopped: () => false,
      enqueueThreadBrainTurn: (_tid, fn) => fn(),
      getRunTurnInBackground: () => async (th, prompt, msg) => {
        woke.push({ threadId: th.id, prompt, msgId: msg.id })
      },
      activeAborts: new Map(),
      getThreads: () => [recentThread, oldThread],
      recordThreadEvent: (tid, ev) => events.push({ tid, ...ev }),
      persistAndNotify: () => {
        persisted += 1
      },
      SUPERVISOR_BRAINS: [{ id: 'deepseek-flash', label: 'DeepSeek' }],
      delayMs: 10,
      now
    })

    assert.deepEqual(res.scheduledThreads, ['st_rec_1'], 'only recently active thread should auto-wake')
    assert.equal(res.handoffCount, 3)
    assert.ok(persisted >= 1)
    assert.equal(recentThread.messages[0].delegations[0].status, 'cancelled')
    assert.equal(recentThread.messages[0].delegations[0].error, '插件重启中断')
    assert.equal(oldThread.messages[0].delegations[0].status, 'cancelled')

    await new Promise((r) => setTimeout(r, 40))
    assert.equal(woke.length, 1)
    assert.equal(woke[0].threadId, 'st_rec_1')
    assert.match(woke[0].prompt, /POST-RESTART AUTONOMOUS RECOVERY · 2 interrupted worker/)
    assert.match(woke[0].prompt, /合入W1并push/)
    assert.match(woke[0].prompt, /修M2两个P1/)
    assert.ok(events.some((e) => e.tid === 'st_rec_1' && e.type === 'job.restart_recovery_triggered'))
    assert.ok(events.some((e) => e.tid === 'st_rec_1' && e.type === 'worker.handoff_created' && e.payload?.reason === 'plugin_restart'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
