import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildIncidentBrief,
  buildWakeupCommand,
  evaluateWatchdogGuardrails,
  loadWatchdogBudget,
  runWatchdogTick
} from '../worker/runtime/homelab-watchdog.mjs'

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-watchdog-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Option A guardrails block storm, blockedHosts, active cooldown, and exhausted daily budget', () => {
  const now = Date.parse('2026-12-28T12:00:00Z')
  const inc = { id: 'inc_1', fingerprint: 'flash:node:failed', nodeId: 'flash', status: 'open' }

  assert.equal(
    evaluateWatchdogGuardrails({ incident: inc, stormPaused: true, stormReason: '4 failures', budgetState: { wakesUsed: 0, cooldowns: {} }, nowMs: now }).code,
    'STORM_PAUSED'
  )
  assert.equal(
    evaluateWatchdogGuardrails({ incident: { ...inc, nodeId: 'm2' }, budgetState: { wakesUsed: 0, cooldowns: {} }, nowMs: now }).code,
    'BLOCKED_HOST'
  )
  assert.equal(
    evaluateWatchdogGuardrails({ incident: { ...inc, nodeId: 'q2c' }, budgetState: { wakesUsed: 0, cooldowns: {} }, nowMs: now }).code,
    'BLOCKED_HOST'
  )
  assert.equal(
    evaluateWatchdogGuardrails({ incident: inc, budgetState: { wakesUsed: 0, cooldowns: { 'flash:node:failed': now + 60_000 } }, nowMs: now }).code,
    'COOLDOWN_ACTIVE'
  )
  assert.equal(
    evaluateWatchdogGuardrails({ incident: inc, budgetState: { wakesUsed: 5, cooldowns: {} }, dailyBudget: 5, nowMs: now }).code,
    'DAILY_BUDGET_EXHAUSTED'
  )
  assert.equal(
    evaluateWatchdogGuardrails({ incident: inc, budgetState: { wakesUsed: 2, cooldowns: {} }, dailyBudget: 5, nowMs: now }).allow,
    true
  )
})

test('buildWakeupCommand enforces Option A read-only plan mode by default across agy/claude/codex/orca', () => {
  const brief = buildIncidentBrief({ id: 'inc_2', nodeId: 'flash', title: 'Test alert', summary: 'unit failed' })
  assert.match(brief, /只读诊断/)

  const agy = buildWakeupCommand('agy', brief)
  assert.equal(agy.bin, 'agy')
  assert.ok(agy.args.includes('--mode') && agy.args.includes('plan'))

  const claude = buildWakeupCommand('claude', brief)
  assert.ok(claude.args.includes('--permission-mode') && claude.args.includes('plan'))

  const codex = buildWakeupCommand('codex', brief)
  assert.ok(codex.args.includes('read-only'))

  const orca = buildWakeupCommand('orca', brief, { title: 'Alert' })
  assert.equal(orca.bin, 'sa-ctl')
  assert.ok(orca.args.includes('--async'))
})

test('runWatchdogTick performs claim -> Option A plan wakeup -> Homelab OS writeback -> 0o600 budget persistence', async (t) => {
  const dir = makeTmpDir(t)
  const budgetPath = path.join(dir, 'budget.json')
  const now = Date.parse('2026-12-28T13:00:00Z')
  const writeCalls = []
  const wakeCommands = []

  const openInc = {
    id: 'inc_demo1',
    fingerprint: 'flash:node:demo-svc',
    severity: 'warn',
    category: 'node',
    nodeId: 'flash',
    title: 'flash demo-svc failed',
    summary: 'systemd demo-svc failed',
    status: 'open'
  }

  const callTool = async (name) => {
    if (name === 'homelab_incidents_list') {
      return { ok: true, data: { healthScore: 94, summary: { open: 1, stormPaused: false }, incidents: [openInc] } }
    }
    if (name === 'homelab_fleet_node') {
      return { ok: true, data: { node: { online: true, load1: 0.4, memUsedGb: 5.1, memTotalGb: 32, tempC: 44 } } }
    }
    return { ok: true, data: {} }
  }
  const invokeWrite = async (tool, args) => {
    writeCalls.push({ tool, args })
    if (tool === 'homelab_incident_claim') return { ok: true, data: { claimed: true, incident: { ...openInc, status: 'triaging' } } }
    return { ok: true, data: { ok: true } }
  }
  const runWake = async (cmdSpec) => {
    wakeCommands.push(cmdSpec)
    return { ok: true, code: 0, stdout: 'Root cause: config typo. Fix plan: revert line 12 and restart.', stderr: '' }
  }

  // 1. Dry-run defaults true: never writes or wakes
  const dry = await runWatchdogTick({ callTool, invokeWrite, runWake, budgetPath, nowMs: now })
  assert.equal(dry.action, 'would_escalate')
  assert.equal(writeCalls.length, 0)
  assert.equal(wakeCommands.length, 0)

  // 2. Live tick: claims, wakes agy in plan mode, updates incident, writes 0o600 budget ledger
  const live = await runWatchdogTick({ dryRun: false, agent: 'agy', callTool, invokeWrite, runWake, budgetPath, nowMs: now })
  assert.equal(live.ok, true)
  assert.equal(live.action, 'escalated')
  assert.equal(live.mode, 'plan')
  assert.equal(wakeCommands.length, 1)
  assert.ok(wakeCommands[0].args.includes('plan'))
  assert.deepEqual(writeCalls.map((c) => c.tool), ['homelab_incident_claim', 'homelab_incident_update'])
  assert.equal(writeCalls[1].args.escalationMode, 'plan')
  assert.equal(writeCalls[1].args.status, 'escalated')

  const st = fs.statSync(budgetPath)
  assert.equal(st.mode & 0o777, 0o600)
  const saved = loadWatchdogBudget(budgetPath, now + 1000)
  assert.equal(saved.wakesUsed, 1)

  // 3. Second tick within 30m cooldown is blocked automatically (no duplicate wakeup!)
  const second = await runWatchdogTick({ dryRun: false, agent: 'agy', callTool, invokeWrite, runWake, budgetPath, nowMs: now + 60_000 })
  assert.equal(second.action, 'blocked_by_guardrail')
  assert.equal(second.guardCode, 'COOLDOWN_ACTIVE')
  assert.equal(wakeCommands.length, 1)
})
