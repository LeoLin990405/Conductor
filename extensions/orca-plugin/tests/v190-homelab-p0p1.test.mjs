import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HOMELAB_READONLY_TOOLS,
  OFFLOAD_ALLOWED_TOOLS,
  callHomelabMcpTool,
  claimOffloadTask,
  completeOffloadTask,
  fetchHomelabSummary,
  heartbeatOffloadTask,
  invokeAllowlistedHomelabWrite,
  isHomelabToolAllowed,
  rankComputeNodes,
  submitOffloadTask
} from '../worker/runtime/index.mjs'

const FAKE_TOKEN = 'hl_tok_v190_secret_must_never_leak_123456'
const TEST_ENV = {
  HOMELAB_MCP_URL: 'https://gateway.example.ts.net:8443/mcp',
  HOMELAB_API_TOKEN: FAKE_TOKEN,
  HOMELAB_NAS_PROBES: 'flash|lancedb|http://192.168.10.140:8765/health'
}

function makeRpcResponse(id, payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }] }
    })
  }
}

test('v19.0+: HOMELAB_READONLY_TOOLS includes models/aps/switches status (44 total) and keeps write/power/incident-ops tools strictly outside', () => {
  assert.equal(HOMELAB_READONLY_TOOLS.length, 44)
  for (const tool of [
    'homelab_task_queue',
    'homelab_jobs_get',
    'homelab_power_mode_status',
    'homelab_incidents_list',
    'homelab_models_status',
    'homelab_aps_status',
    'homelab_switches_status'
  ]) {
    assert.equal(isHomelabToolAllowed(tool), true, `expected ${tool} to be read-only allowed`)
  }
  for (const writeTool of [
    'homelab_task_submit',
    'homelab_task_claim',
    'homelab_task_heartbeat',
    'homelab_task_complete',
    'homelab_power_mode_switch',
    'homelab_incident_report',
    'homelab_incident_claim',
    'homelab_incident_update',
    'homelab_incident_resolve',
    'homelab_ap_action',
    'homelab_switch_action'
  ]) {
    assert.equal(isHomelabToolAllowed(writeTool), false, `expected ${writeTool} to stay outside read-only list`)
    assert.equal(HOMELAB_READONLY_TOOLS.includes(writeTool), false)
  }
})

test('v19.0: callHomelabMcpTool refuses offload write and power switch tools before fetch', async () => {
  let fetched = 0
  const fetchFn = async () => {
    fetched += 1
    throw new Error('must not fetch')
  }
  for (const tool of [
    'homelab_task_submit',
    'homelab_task_claim',
    'homelab_task_heartbeat',
    'homelab_task_complete',
    'homelab_power_mode_switch'
  ]) {
    const res = await callHomelabMcpTool(tool, {}, { env: TEST_ENV, fetchFn })
    assert.equal(res.ok, false)
    assert.equal(res.errorCode, 'TOOL_NOT_ALLOWLISTED')
  }
  assert.equal(fetched, 0)
})

test('v19.0: invokeAllowlistedHomelabWrite enforces Set allowlist, URL rules, redirect=error, and token scrubbing', async () => {
  const allowSet = new Set(['homelab_task_submit'])
  let fetched = 0
  const noFetch = async () => {
    fetched += 1
    throw new Error('must not fetch')
  }

  const badSet = await invokeAllowlistedHomelabWrite('homelab_task_submit', {}, ['homelab_task_submit'], { env: TEST_ENV, fetchFn: noFetch })
  assert.equal(badSet.ok, false)
  assert.equal(badSet.errorCode, 'TOOL_NOT_ALLOWLISTED')

  const notInSet = await invokeAllowlistedHomelabWrite('homelab_power_mode_switch', { mode: 'turbo' }, allowSet, { env: TEST_ENV, fetchFn: noFetch })
  assert.equal(notInSet.ok, false)
  assert.equal(notInSet.errorCode, 'TOOL_NOT_ALLOWLISTED')

  const badUrl = await invokeAllowlistedHomelabWrite('homelab_task_submit', {}, allowSet, {
    env: { HOMELAB_MCP_URL: 'https://public.example.com/mcp', HOMELAB_API_TOKEN: FAKE_TOKEN },
    fetchFn: noFetch
  })
  assert.equal(badUrl.ok, false)
  assert.equal(badUrl.errorCode, 'DISALLOWED_URL')
  assert.equal(fetched, 0)

  let lastInit = null
  const okRes = await invokeAllowlistedHomelabWrite('homelab_task_submit', { command: 'npm test' }, allowSet, {
    env: TEST_ENV,
    fetchFn: async (_url, init) => {
      lastInit = init
      const req = JSON.parse(init.body)
      return makeRpcResponse(req.id, { taskId: 't_1' })
    }
  })
  assert.equal(okRes.ok, true)
  assert.equal(lastInit.redirect, 'error')
  assert.deepEqual(okRes.data, { taskId: 't_1' })

  const leaked = await invokeAllowlistedHomelabWrite('homelab_task_submit', {}, allowSet, {
    env: TEST_ENV,
    fetchFn: async () => ({
      ok: false,
      status: 403,
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => `Denied Authorization: Bearer ${FAKE_TOKEN}`
    })
  })
  assert.equal(leaked.ok, false)
  assert.equal(leaked.errorCode, 'HTTP_403')
  assert.equal(JSON.stringify(leaked).includes(FAKE_TOKEN), false)
})

test('v19.0: fetchHomelabSummary fetches taskQueue and powerMode in parallel and fails open individually', async () => {
  const seenTools = new Set()
  const okSummary = await fetchHomelabSummary({
    env: TEST_ENV,
    fetchFn: async (url, init) => {
      if (String(url).includes('/health')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ status: 'ok' })
        }
      }
      const req = JSON.parse(init.body)
      seenTools.add(req.params.name)
      const payloads = {
        homelab_overview: { online: 8, total: 9 },
        homelab_fleet_alerts: { alerts: [] },
        knowledge_stack_status: { vectorWorkflow: { nodeId: 'flash' } },
        homelab_task_queue: { nodes: [{ id: 'flash', idleScore: 95, maxSlots: 4, usedSlots: 1 }] },
        homelab_power_mode_status: { mode: 'low-power', watts: 301.8, elasticActive: 1, elasticTotal: 6 }
      }
      return makeRpcResponse(req.id, payloads[req.params.name] ?? {})
    }
  })
  assert.equal(okSummary.ok, true)
  assert.equal(seenTools.has('homelab_task_queue'), true)
  assert.equal(seenTools.has('homelab_power_mode_status'), true)
  assert.deepEqual(okSummary.taskQueue, { nodes: [{ id: 'flash', idleScore: 95, maxSlots: 4, usedSlots: 1 }] })
  assert.deepEqual(okSummary.powerMode, { mode: 'low-power', watts: 301.8, elasticActive: 1, elasticTotal: 6 })

  const partial = await fetchHomelabSummary({
    env: TEST_ENV,
    fetchFn: async (url, init) => {
      if (String(url).includes('/health')) {
        return { ok: true, status: 200, headers: new Headers(), text: async () => '{"ok":true}' }
      }
      const req = JSON.parse(init.body)
      if (req.params.name === 'homelab_task_queue') throw new Error('queue timeout')
      if (req.params.name === 'homelab_power_mode_status') {
        return makeRpcResponse(req.id, { mode: 'balanced', watts: 280 })
      }
      return makeRpcResponse(req.id, { online: 7 })
    }
  })
  assert.equal(partial.ok, true)
  assert.equal(partial.taskQueue, null)
  assert.deepEqual(partial.powerMode, { mode: 'balanced', watts: 280 })
})

test('v19.0: rankComputeNodes filters offline, blockedHosts (case/prefix), missing tools, and ranks flash+idle first', () => {
  const queue = {
    nodes: [
      { id: 'm2', name: 'M2 Laptop', online: true, idle_score: 100, max_slots: 8, used_slots: 0, spinning_hdds: false, load_ratio: 0.05, tools: ['node', 'git'] },
      { id: 'M2.example.ts.net', name: 'M2 FQDN', online: true, idleScore: 99, maxSlots: 8, usedSlots: 0, spinningHdds: false, loadRatio: 0.05, tools: ['node', 'git'] },
      { id: 'm20', name: 'Compute 20', online: true, idleScore: 70, maxSlots: 2, usedSlots: 0, spinningHdds: false, loadRatio: 0.2, memAvailGb: 16, tempC: 45, tools: ['node', 'git'] },
      { id: 'offline-1', online: false, idleScore: 99, maxSlots: 4, usedSlots: 0, spinningHdds: false, loadRatio: 0.01, tools: ['node', 'git'] },
      { id: 'hdd-box', name: 'Spinning NAS', role: 'storage', online: true, idleScore: 98, maxSlots: 4, usedSlots: 0, spinning_hdds: true, loadRatio: 0.02, memAvailGb: 32, tempC: 36, tools: ['node', 'git'] },
      { id: 'flash-full', online: true, idleScore: 95, maxSlots: 2, usedSlots: 2, spinningHdds: false, loadRatio: 0.8, memAvailGb: 12, tempC: 50, tools: ['node', 'git'] },
      { id: 'flash-idle-high-load', online: true, idleScore: 85, maxSlots: 4, usedSlots: 1, spinningHdds: false, loadRatio: 0.6, memAvailGb: 48, tempC: 49, tools: ['node', 'git'] },
      { id: 'flash-idle-best', online: true, idleScore: 85, maxSlots: 4, usedSlots: 1, spinningHdds: false, loadRatio: 0.15, memAvailGb: 48, tempC: 42, tools: ['node', 'git', 'cargo'] },
      { id: 'no-node-tool', online: true, idleScore: 99, maxSlots: 4, usedSlots: 0, spinningHdds: false, loadRatio: 0.01, tools: ['python'] }
    ]
  }

  const ranked = rankComputeNodes(queue, { avoidSpinningHdds: true, blockedHosts: ['m2'], requiredTools: ['node', 'git'] })
  assert.deepEqual(
    ranked.map((n) => n.id),
    ['flash-idle-best', 'flash-idle-high-load', 'm20', 'flash-full', 'hdd-box']
  )
  assert.equal(ranked.some((n) => n.id.toLowerCase() === 'm2' || n.id.toLowerCase().startsWith('m2.')), false)
  const best = ranked[0]
  assert.equal(best.freeSlots, 3)
  assert.equal(best.spinningHdds, false)
  assert.equal(best.memAvailGb, 48)
  assert.equal(best.tempC, 42)
  assert.ok(Array.isArray(best.reasons) && best.reasons.length > 0)
  assert.deepEqual(Object.keys(best).sort(), [
    'freeSlots', 'id', 'idleScore', 'memAvailGb', 'name', 'os', 'reasons', 'role', 'runner', 'sleepingHdd', 'spinningHdds', 'tempC', 'tools'
  ])

  // With avoidSpinningHdds: false, high idleScore + free slots spinning HDD ranks ahead
  const withHdd = rankComputeNodes(queue, { avoidSpinningHdds: false, blockedHosts: ['m2'] })
  assert.equal(withHdd[0].id, 'no-node-tool')
  assert.equal(withHdd[1].id, 'hdd-box')
})

test('v19.0: OFFLOAD_ALLOWED_TOOLS contains exactly the 4 task lifecycle tools', () => {
  assert.equal(OFFLOAD_ALLOWED_TOOLS instanceof Set, true)
  assert.deepEqual(
    [...OFFLOAD_ALLOWED_TOOLS].sort(),
    ['homelab_task_claim', 'homelab_task_complete', 'homelab_task_heartbeat', 'homelab_task_submit']
  )
})

test('v19.0: submitOffloadTask validates command/host, defaults to dryRun=true, and invokes allowlisted write when dryRun=false', async () => {
  let called = 0
  const spyFetch = async (_url, init) => {
    called += 1
    const req = JSON.parse(init.body)
    return makeRpcResponse(req.id, { taskId: 'task-42', status: 'queued', sent: req.params })
  }

  for (const bad of [
    { command: '' },
    { command: '   ' },
    { command: 'echo ok\0whoami' },
    { command: 'x'.repeat(1025) },
    { command: 'npm test', host: 'm2' },
    { command: 'npm test', host: 'M2.example.ts.net' }
  ]) {
    const res = await submitOffloadTask({ ...bad, dryRun: false, env: TEST_ENV, fetchFn: spyFetch })
    assert.equal(res.ok, false, `expected invalid input to fail: ${JSON.stringify(bad).slice(0, 60)}`)
  }
  assert.equal(called, 0)

  // Default dryRun=true MUST NOT call fetch
  const dry = await submitOffloadTask({
    command: 'npm test',
    cwd: '/srv/app',
    host: 'flash',
    label: 'unit-tests',
    requiredTools: ['node'],
    estimatedMemGb: 2,
    timeoutSec: 120,
    env: TEST_ENV,
    fetchFn: spyFetch
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.tool, 'homelab_task_submit')
  assert.equal(dry.payload.command, 'npm test')
  assert.equal(dry.payload.autoClaim, true)
  assert.equal(called, 0)

  // Explicit dryRun=false calls homelab_task_submit
  const live = await submitOffloadTask({
    command: 'npm test',
    host: 'flash',
    autoClaim: false,
    dryRun: false,
    env: TEST_ENV,
    fetchFn: spyFetch
  })
  assert.equal(live.ok, true)
  assert.equal(live.dryRun, false)
  assert.equal(called, 1)
  assert.equal(live.data.sent.name, 'homelab_task_submit')
  assert.equal(live.data.sent.arguments.autoClaim, false)
})

test('v19.0: claim/heartbeat/complete offload helpers validate taskId and route through OFFLOAD_ALLOWED_TOOLS', async () => {
  const seen = []
  const fetchFn = async (_url, init) => {
    const req = JSON.parse(init.body)
    seen.push(req.params)
    return makeRpcResponse(req.id, { ok: true, tool: req.params.name })
  }

  for (const fn of [claimOffloadTask, heartbeatOffloadTask, completeOffloadTask]) {
    const bad = await fn({ taskId: '   ' }, { env: TEST_ENV, fetchFn })
    assert.equal(bad.ok, false)
    assert.equal(bad.errorCode, 'INVALID_TASK_ID')
  }
  assert.equal(seen.length, 0)

  const blockedClaim = await claimOffloadTask({ taskId: 't1', host: 'm2' }, { env: TEST_ENV, fetchFn })
  assert.equal(blockedClaim.ok, false)
  assert.equal(blockedClaim.errorCode, 'BLOCKED_HOST')
  assert.equal(seen.length, 0)

  const c = await claimOffloadTask({ taskId: 't1', host: 'flash', workerId: 'w1', leaseSec: 60 }, { env: TEST_ENV, fetchFn })
  const h = await heartbeatOffloadTask({ taskId: 't1', workerId: 'w1', leaseSec: 60, status: 'running' }, { env: TEST_ENV, fetchFn })
  const d = await completeOffloadTask({ taskId: 't1', workerId: 'w1', exitCode: 0, status: 'done', summary: 'ok' }, { env: TEST_ENV, fetchFn })

  assert.equal(c.ok, true)
  assert.equal(h.ok, true)
  assert.equal(d.ok, true)
  assert.deepEqual(seen.map((s) => s.name), [
    'homelab_task_claim',
    'homelab_task_heartbeat',
    'homelab_task_complete'
  ])
  assert.equal(seen[2].arguments.exitCode, 0)
  assert.equal(seen[2].arguments.summary, 'ok')
})
