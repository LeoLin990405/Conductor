import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HOMELAB_READONLY_TOOLS,
  callHomelabMcpTool,
  fetchHomelabSummary,
  probeFleetWithHomelabOs,
  triggerKnowledgeVectorRun
} from '../worker/runtime/homelab-os-client.mjs'
import { executeInProcessDispatcherOp } from '../worker/orchestrator/dispatcher-ops.mjs'
import { parseFreehandAction } from '../worker/orchestrator/freehand-action-parser.mjs'
import { registerHomelabHandlers } from '../worker/orchestrator/homelab-rpc.mjs'

const TEST_ENV = {
  HOMELAB_MCP_URL: 'https://gateway.example.ts.net:8443/mcp',
  HOMELAB_API_TOKEN: 'tok_v181_secret_value_should_never_leak',
  HOMELAB_NAS_PROBES: ''
}

function jsonResponse(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj)
  }
}

test('v18.1: knowledge_vector_run stays blocked for autonomous Brain while UI helper validates enums and handles busy exit=75', async () => {
  assert.equal(HOMELAB_READONLY_TOOLS.includes('knowledge_vector_run'), false)
  const blocked = await callHomelabMcpTool('knowledge_vector_run', { pipeline: 'lancedb' }, {
    env: TEST_ENV,
    fetchFn: async () => { throw new Error('must not be called') }
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.errorCode, 'TOOL_NOT_ALLOWLISTED')

  const badPipe = await triggerKnowledgeVectorRun({ pipeline: 'rm_rf' }, { env: TEST_ENV })
  assert.equal(badPipe.ok, false)
  assert.equal(badPipe.errorCode, 'INVALID_PIPELINE')

  const badScope = await triggerKnowledgeVectorRun({ pipeline: 'lancedb', scope: 'secrets' }, { env: TEST_ENV })
  assert.equal(badScope.ok, false)
  assert.equal(badScope.errorCode, 'INVALID_SCOPE')

  const calls = []
  const okRes = await triggerKnowledgeVectorRun({ pipeline: 'lancedb', scope: 'memory' }, {
    env: TEST_ENV,
    fetchFn: async (_url, init) => {
      calls.push(JSON.parse(init.body))
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ status: 'started' }) }] } })
    }
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.skipped, false)
  assert.equal(calls[0].params.name, 'knowledge_vector_run')
  assert.deepEqual(calls[0].params.arguments, { pipeline: 'lancedb', scope: 'memory' })

  const busyRes = await triggerKnowledgeVectorRun({ pipeline: 'lancedb', scope: 'knowledge' }, {
    env: TEST_ENV,
    fetchFn: async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'flock busy (exit=75)' }] } })
  })
  assert.equal(busyRes.ok, true)
  assert.equal(busyRes.skipped, true)
  assert.equal(busyRes.reason, 'ALREADY_RUNNING')
})

test('v18.1: fetchHomelabSummary includes knowledgeStack in parallel', async () => {
  const res = await fetchHomelabSummary({
    env: TEST_ENV,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body)
      const name = body.params.name
      const data =
        name === 'homelab_overview'
          ? { host: 'Leo-Router-N100', wanOnline: true, wanLatencyMs: 6.5, fleetOnline: 34, fleetTotal: 35 }
          : name === 'homelab_fleet_alerts'
            ? { alerts: [] }
            : name === 'knowledge_stack_status'
              ? { lancedb: { chunks: 10078, sources: 2196 }, vectorWorkflow: { running: true, embedder: { id: 'm4a-metal-bge-m3', latencyMs: 3.4, online: true, tunnelActive: true } } }
              : {}
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } })
    }
  })
  assert.equal(res.ok, true)
  assert.equal(res.knowledgeStack.lancedb.chunks, 10078)
  assert.equal(res.knowledgeStack.vectorWorkflow.embedder.id, 'm4a-metal-bge-m3')
})

test('v18.1: probeFleetWithHomelabOs deduplicates -direct router aliases and matches n100 gateway via overview.host', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v181-fleet-'))
  const cfgPath = path.join(tmpDir, 'fleet.json')
  fs.writeFileSync(cfgPath, JSON.stringify({
    localHostId: 'm5',
    blockedHosts: ['m2'],
    hosts: [
      { id: 'm5', label: 'M5', os: 'macos', isLocal: true },
      { id: 'r4s-direct', label: 'R4S', os: 'router', ssh: 'r4s-direct' },
      { id: 'datang-direct', label: 'Datang', os: 'router', ssh: 'datang-direct' },
      { id: 'n100', label: 'N100', os: 'router', ssh: 'n100' }
    ]
  }))
  try {
    const res = await probeFleetWithHomelabOs({
      env: TEST_ENV,
      configPath: cfgPath,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init.body)
        const data =
          body.params.name === 'homelab_fleet_status'
            ? {
                nodes: [
                  { id: 'm5', online: true, latencyMs: 0 },
                  { id: 'r4s', online: true, latencyMs: 22.6, tempC: 22.2 },
                  { id: 'datang', online: true, latencyMs: 12.4 },
                  { id: 'm2', online: true, latencyMs: 10 }
                ]
              }
            : { host: 'Leo-Router-N100', wanOnline: true, wanLatencyMs: 6.7, tempC: 17, memUsedGb: 0.8, memTotalGb: 15.4 }
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } })
      }
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.hosts.map((h) => h.id), ['m5', 'r4s-direct', 'datang-direct', 'n100'])
    assert.equal(res.hosts.find((h) => h.id === 'r4s-direct').tempC, 22.2)
    assert.equal(res.hosts.find((h) => h.id === 'n100').online, true)
    assert.equal(res.hosts.find((h) => h.id === 'n100').ms, 6.7)
    assert.equal(res.hosts.find((h) => h.id === 'n100').memTotalGb, 15.4)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v18.1: parser + dispatcher-ops handle memory search_lancedb (hybrid, redacted, fail-open)', async () => {
  const act = parseFreehandAction(JSON.stringify({ action: 'memory', op: 'search_lancedb', query: 'ha500 隧道', domain: 'knowledge', limit: 4 }))
  assert.equal(act.action, 'memory')
  assert.equal(act.op, 'search_lancedb')
  assert.equal(act.domain, 'knowledge')

  const seen = []
  const okRes = await executeInProcessDispatcherOp(act, {
    threadId: 'th_v181',
    homelabDeps: {
      searchLanceDb: async (params) => {
        seen.push(params)
        return {
          ok: true,
          data: {
            results: [
              { source_id: 'obsidian:a.md', domain: 'knowledge', text: 'M4a bge-m3 tunnel sk-1234567890abcdefghij1234' }
            ]
          }
        }
      }
    }
  })
  assert.equal(okRes.ok, true)
  assert.equal(seen[0].mode, 'hybrid')
  assert.equal(seen[0].domain, 'knowledge')
  assert.equal(okRes.output.includes('sk-1234567890'), false)
  assert.match(okRes.output, /\[knowledge\] `obsidian:a\.md`/)

  const failRes = await executeInProcessDispatcherOp(act, {
    threadId: 'th_v181',
    homelabDeps: {
      searchLanceDb: async () => ({ ok: false, errorCode: 'TIMEOUT', error: 'timed out' })
    }
  })
  assert.equal(failRes.ok, false)
  assert.match(failRes.error, /timed out/)
})

test('v18.1: homelab-rpc forwards knowledgeStack and registers UI-only supervisor.knowledgeVectorRun', async () => {
  const handlers = new Map()
  registerHomelabHandlers({
    orca: { panels: { handle: (name, fn) => { handlers.set(name, fn); return { dispose() {} } } } },
    trackDisposable: () => {},
    homelabDeps: {
      fetchHomelabSummary: async () => ({ ok: true, source: 'homelab-os', overview: {}, alerts: [], nasServices: [], knowledgeStack: { qdrant: { points: 1862 } } }),
      triggerKnowledgeVectorRun: async (input) => ({ ok: true, pipeline: input.pipeline, scope: input.scope || null, skipped: false })
    }
  })
  const ov = await handlers.get('supervisor.homelabOverview')()
  assert.equal(ov.knowledgeStack.qdrant.points, 1862)
  const vr = await handlers.get('supervisor.knowledgeVectorRun')({ pipeline: 'lancedb', scope: 'memory' })
  assert.equal(vr.ok, true)
  assert.equal(vr.pipeline, 'lancedb')
  assert.equal(vr.scope, 'memory')
})
