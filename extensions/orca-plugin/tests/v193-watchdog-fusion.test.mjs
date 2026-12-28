import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  getWatchdogStatusSnapshot,
  pickWatchdogAgent,
  startHomelabWatchdogScheduler
} from '../worker/orchestrator/homelab-watchdog-service.mjs'
import { rankComputeNodes } from '../worker/runtime/homelab-compute-offload.mjs'

test('v19.3: pickWatchdogAgent routes around depleted quota agents', () => {
  const roster = [
    { id: 'antigravity', available: true, depleted: true },
    { id: 'claude', available: true, depleted: false },
    { id: 'codex', available: true, depleted: false }
  ]
  assert.equal(pickWatchdogAgent(roster), 'claude')
  assert.equal(pickWatchdogAgent(roster, 'codex'), 'codex')
  assert.equal(pickWatchdogAgent([]), 'agy')
})

test('v19.3: getWatchdogStatusSnapshot merges active incidents and 0600 budget safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v193-wd-'))
  try {
    const budgetPath = path.join(tmp, 'budget.json')
    const snap = await getWatchdogStatusSnapshot({
      budgetPath,
      callTool: async (name) => {
        assert.equal(name, 'homelab_incidents_list')
        return {
          ok: true,
          data: {
            healthScore: 92,
            summary: { open: 1, triaging: 0, escalated: 0, verifying: 0, activeTotal: 1, stormPaused: false },
            incidents: [{ id: 'inc_1', severity: 'warn', nodeId: 'flash', title: 'svc down', status: 'open' }]
          }
        }
      },
      roster: [{ id: 'antigravity', available: true, depleted: false }]
    })
    assert.equal(snap.ok, true)
    assert.equal(snap.mode, 'plan')
    assert.equal(snap.agent, 'agy')
    assert.equal(snap.dailyBudget, 5)
    assert.equal(snap.summary.open, 1)
    assert.deepEqual(snap.blockedHosts, ['m2', 'q2c'])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v19.3: startHomelabWatchdogScheduler enforces Option A plan mode and respects pause/disable', async () => {
  const seen = []
  const pausedHandle = startHomelabWatchdogScheduler({
    disablePoller: true,
    isPaused: () => true,
    tickFn: async (opts) => { seen.push(opts); return { ok: true, action: 'idle' } }
  })
  assert.equal((await pausedHandle.runTick()).reason, 'PAUSED')
  assert.equal(seen.length, 0)
  pausedHandle.stop()

  const liveHandle = startHomelabWatchdogScheduler({
    disablePoller: true,
    getPolicy: () => ({ homelabWatchdogEnabled: true }),
    getRoster: () => [{ id: 'codex', available: true, depleted: false }],
    tickFn: async (opts) => { seen.push(opts); return { ok: true, action: 'idle' } }
  })
  await liveHandle.runTick({ dryRun: false })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].mode, 'plan')
  assert.equal(seen[0].agent, 'codex')
  assert.equal(seen[0].dailyBudget, 5)
  assert.equal(liveHandle.getLastTick().action, 'idle')
  liveHandle.stop()
})

test('v19.3: rankComputeNodes skips sleeping HDD NASes and tags Windows powershell-tar runner', () => {
  const ranked = rankComputeNodes({
    nodes: [
      { id: 'nas-hdd', online: true, spinningHdds: true, hddPowerState: 'standby', idleScore: 99, freeSlots: 4 },
      { id: 'win-box', online: true, os: 'windows', spinningHdds: false, idleScore: 80, freeSlots: 2 },
      { id: 'flash-box', online: true, os: 'linux', spinningHdds: false, idleScore: 95, freeSlots: 4 }
    ]
  })
  assert.deepEqual(ranked.map((n) => n.id), ['flash-box', 'win-box'])
  assert.equal(ranked[1].runner, 'powershell-tar')
  assert.equal(ranked[0].runner, 'rsync')
})
