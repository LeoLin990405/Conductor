/**
 * tests/v180-homelab-brain-rpc.test.mjs
 *
 * Domain C tests for v18.0.0:
 *   - `freehand-action-parser.mjs` (`homelab` action + stream phase + prose fallback guard)
 *   - `freehand-protocol.mjs` (`FREEHAND_V2_ACTIONS` + `buildFreehandSystemPrompt` <= 260 words)
 *   - `brain-transport.mjs` (`SUPERVISOR_OPENAI_TOOLS` + `serializeOpenAiToolCallsToFreehandText`)
 *   - `dispatcher-ops.mjs` (in-process read-only `homelab` op, allowlist, blockedHosts, redaction, <=4800 cap)
 *   - `homelab-rpc.mjs` (4 RPC handlers, strict allowlist, fail-open status, dryRun default true)
 *   - Wiring invariants (`rpc-registry.mjs` <= 1400, `turn-executor.mjs` <= 1400, `supervisor-chat.mjs` default prober)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  SUPERVISOR_OPENAI_TOOLS,
  serializeOpenAiToolCallsToFreehandText
} from '../worker/orchestrator/brain-transport.mjs'
import { executeInProcessDispatcherOp } from '../worker/orchestrator/dispatcher-ops.mjs'
import {
  FREEHAND_V2_ACTIONS,
  buildFreehandSystemPrompt,
  extractPartialReplyStream,
  parseFreehandActions
} from '../worker/orchestrator/freehand-protocol.mjs'
import { registerHomelabHandlers } from '../worker/orchestrator/homelab-rpc.mjs'
import { enqueueMemoryCandidate, loadMemoryQueue } from '../worker/knowledge/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')

function makeTempDir(prefix = 'conductor-v180-c-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createFakeOrca() {
  const handlers = new Map()
  const disposables = []
  return {
    handlers,
    disposables,
    ctx: {
      orca: {
        panels: {
          handle(name, fn) {
            assert.equal(handlers.has(name), false, `duplicate RPC registration: ${name}`)
            handlers.set(name, fn)
            return { dispose() { handlers.delete(name) } }
          }
        }
      },
      trackDisposable(d) {
        disposables.push(d)
        return d
      }
    }
  }
}

test('v18.0 freehand-action-parser & protocol: homelab action, FREEHAND_V2_ACTIONS, and <=260 word prompt', () => {
  assert.ok(FREEHAND_V2_ACTIONS.includes('homelab'), 'FREEHAND_V2_ACTIONS must include homelab')

  for (const op of ['overview', 'fleet', 'alerts', 'nas', 'lancedb']) {
    const acts = parseFreehandActions(JSON.stringify({ action: 'homelab', op }))
    assert.equal(acts.length, 1, `expected 1 parsed action for op=${op}`)
    assert.deepEqual(acts[0], { action: 'homelab', op })
  }

  const callActs = parseFreehandActions(
    JSON.stringify({ action: 'homelab', op: 'call', tool: 'nas_status', args: { host: 'ha500' } })
  )
  assert.equal(callActs.length, 1)
  assert.equal(callActs[0].action, 'homelab')
  assert.equal(callActs[0].op, 'call')
  assert.equal(callActs[0].tool, 'nas_status')
  assert.deepEqual(callActs[0].args, { host: 'ha500' })

  // Invalid op rejected and NOT swallowed as prose reply
  const badOp = parseFreehandActions(JSON.stringify({ action: 'homelab', op: 'shell_exec' }))
  assert.equal(badOp.length, 0)

  // Missing tool on op='call' rejected cleanly
  const missingTool = parseFreehandActions(JSON.stringify({ action: 'homelab', op: 'call' }))
  assert.equal(missingTool.length, 0)

  // Non-object args defaults to {}
  const defaultArgs = parseFreehandActions(JSON.stringify({ action: 'homelab', op: 'call', tool: 'homelab_overview', args: 'bad' }))
  assert.equal(defaultArgs.length, 1)
  assert.deepEqual(defaultArgs[0].args, {})

  // Streaming partial phase treated as thinking
  assert.deepEqual(extractPartialReplyStream('{"action":"homelab","op":"over'), { phase: 'thinking', content: '' })

  // Prompt word budget <= 260 words with homelab documented
  const prompt = buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/tmp/Conductor',
    memoryFile: '/tmp/mem.md',
    scratchDir: '/tmp/scratch'
  })
  const wordCount = prompt.split(/\s+/).filter(Boolean).length
  assert.ok(wordCount <= 260, `buildFreehandSystemPrompt exceeded 260-word cap (${wordCount} words)`)
  assert.match(prompt, /"action":"homelab"/)
  assert.match(prompt, /overview\|fleet\|alerts\|nas\|lancedb\|call/)
})

test('v18.0 brain-transport: exposes native homelab tool schema and serializes tool_calls', () => {
  const homelabTool = SUPERVISOR_OPENAI_TOOLS.find((t) => t?.function?.name === 'homelab')
  assert.ok(homelabTool, 'SUPERVISOR_OPENAI_TOOLS must include homelab tool')
  assert.deepEqual(
    homelabTool.function.parameters.properties.op.enum,
    ['overview', 'fleet', 'alerts', 'nas', 'lancedb', 'call']
  )

  const serialized = serializeOpenAiToolCallsToFreehandText([
    {
      name: 'homelab',
      arguments: JSON.stringify({ op: 'call', tool: 'homelab_fleet_alerts', args: {} })
    }
  ])
  const parsed = parseFreehandActions(serialized)
  assert.equal(parsed.length, 1)
  assert.deepEqual(parsed[0], { action: 'homelab', op: 'call', tool: 'homelab_fleet_alerts', args: {} })
})

test('v18.0 dispatcher-ops: executes all homelab ops read-only with allowlist, blockedHosts filter, redaction & size cap', async () => {
  const called = []
  const homelabDeps = {
    fetchHomelabSummary: async () => {
      called.push('overview')
      return {
        ok: true,
        source: 'homelab-os',
        overview: { status: 'healthy', note: 'Authorization: Bearer super-secret-token-123456' },
        alerts: [{ id: 'a1', severity: 'warn' }],
        nasServices: [{ host: 'ha500', name: 'lancedb', ok: true }],
        checkedAt: 1700000000000,
        error: null
      }
    },
    probeFleetWithHomelabOs: async () => {
      called.push('fleet')
      return {
        ok: true,
        source: 'homelab-os',
        blockedHosts: ['m2'],
        hosts: [
          { id: 'm4a', online: true, load1: 0.42, memUsedGb: 8, memTotalGb: 16, tempC: 48 },
          { id: 'n305', online: false, load1: null },
          { id: 'm2', online: true, load1: 0.1 } // must be stripped even if returned!
        ]
      }
    },
    callHomelabMcpTool: async (tool, args) => {
      called.push(`call:${tool}`)
      return {
        ok: true,
        tool,
        data: { args, big: 'x'.repeat(8000), leaked: 'sk-1234567890abcdef1234567890' },
        latencyMs: 12,
        errorCode: null,
        error: null
      }
    },
    loadHomelabEnv: () => ({
      url: 'https://gateway.example.ts.net:8443/mcp',
      hasToken: true,
      nasProbes: [{ host: 'ha500', name: 'lancedb', url: 'http://192.168.10.132:8765/health' }]
    }),
    probeNasServices: async (probes) => {
      called.push(`nas:${probes.length}`)
      return [{ host: 'ha500', name: 'lancedb', ok: true, status: 200, latencyMs: 5, details: { ok: true }, error: null }]
    },
    checkLanceDbHealth: async () => {
      called.push('lancedb')
      return { ok: true, status: 200, latencyMs: 9, data: { status: 'ok', version: '0.1.0' } }
    }
  }

  // 1. overview redacts Bearer secret
  const ov = await executeInProcessDispatcherOp({ action: 'homelab', op: 'overview' }, { homelabDeps })
  assert.equal(ov.ok, true)
  assert.equal(ov.op, 'overview')
  assert.equal(ov.output.includes('super-secret-token-123456'), false)
  assert.match(ov.output, /REDACTED/)

  // 2. fleet summarizes online/total and omits blocked host m2
  const fl = await executeInProcessDispatcherOp({ action: 'homelab', op: 'fleet' }, { homelabDeps })
  assert.equal(fl.ok, true)
  assert.match(fl.summary, /1\/2/)
  assert.equal(/\bm2\b/.test(fl.output), false, 'blocked host m2 must not appear in fleet output')
  assert.match(fl.output, /m4a/)
  assert.match(fl.output, /n305/)

  // 3. alerts calls homelab_fleet_alerts and caps output <= 4800 chars + redacts sk- token
  const al = await executeInProcessDispatcherOp({ action: 'homelab', op: 'alerts' }, { homelabDeps })
  assert.equal(al.ok, true)
  assert.ok(al.output.length <= 4800, `output exceeded 4800 chars (${al.output.length})`)
  assert.equal(al.output.includes('sk-1234567890abcdef1234567890'), false)
  assert.ok(called.includes('call:homelab_fleet_alerts'))

  // 4. nas uses loadHomelabEnv().nasProbes
  const nas = await executeInProcessDispatcherOp({ action: 'homelab', op: 'nas' }, { homelabDeps })
  assert.equal(nas.ok, true)
  assert.ok(called.includes('nas:1'))
  assert.match(nas.output, /ha500/)

  // 5. lancedb
  const ldb = await executeInProcessDispatcherOp({ action: 'homelab', op: 'lancedb' }, { homelabDeps })
  assert.equal(ldb.ok, true)
  assert.match(ldb.output, /0\.1\.0/)

  // 6. call rejects non-allowlisted tool WITHOUT invoking callHomelabMcpTool
  const callsBefore = called.length
  const denied = await executeInProcessDispatcherOp(
    { action: 'homelab', op: 'call', tool: 'terminal_exec', args: { cmd: 'whoami' } },
    { homelabDeps }
  )
  assert.equal(denied.ok, false)
  assert.equal(denied.errorCode, 'TOOL_NOT_ALLOWLISTED')
  assert.equal(called.length, callsBefore)

  // 7. call allows read-only tool
  const allowed = await executeInProcessDispatcherOp(
    { action: 'homelab', op: 'call', tool: 'nas_status', args: { detail: true } },
    { homelabDeps }
  )
  assert.equal(allowed.ok, true)
  assert.ok(called.includes('call:nas_status'))
  assert.ok(allowed.output.length <= 4800)
})

test('v18.0 homelab-rpc: registers 4 handlers (no duplicate probeFleet), enforces allowlist & dryRun default', async () => {
  const tmpDir = makeTempDir()
  try {
    enqueueMemoryCandidate(tmpDir, {
      id: 'mq_test_1',
      kind: 'fact',
      text: 'HA500 LanceDB runs on port 8765 with bge-m3 embeddings.'
    })
    assert.equal(loadMemoryQueue(tmpDir).length, 1)

    const fake = createFakeOrca()
    let mcpCalls = 0
    registerHomelabHandlers({
      ...fake.ctx,
      memoryBaseDir: tmpDir,
      homelabDeps: {
        fetchHomelabSummary: async () => ({
          ok: true,
          source: 'homelab-os',
          overview: { hosts: 12 },
          alerts: [],
          nasServices: [],
          checkedAt: 1700000000001,
          error: null
        }),
        callHomelabMcpTool: async (tool, args) => {
          mcpCalls += 1
          return { ok: true, tool, data: { ok: true, args }, latencyMs: 7, errorCode: null, error: null }
        },
        checkLanceDbHealth: async () => ({ ok: false, errorCode: 'LANCEDB_NETWORK_ERROR', error: 'offline' }),
        createLanceDbClient: () => ({ search: async () => ({ ok: false, error: 'offline' }) }),
        loadMemoriesForDecay: () => [
          { id: 'm_old', tier: 'experience', text: 'old item', createdAt: Date.now() - 120 * 86_400_000 }
        ]
      }
    })

    // Exact 11 handlers (incl. v19.7 confirmSwarmPlan, knowledgeVectorRun, pluginStatus, memoryHandoff* & v19.3 watchdog*); must NOT double-register supervisor.probeFleet
    assert.deepEqual(
      [...fake.handlers.keys()].sort(),
      [
        'supervisor.confirmSwarmPlan',
        'supervisor.homelabCall',
        'supervisor.homelabOverview',
        'supervisor.knowledgeVectorRun',
        'supervisor.memoryHandoffRun',
        'supervisor.memoryHandoffStatus',
        'supervisor.memoryLifecycleProcess',
        'supervisor.memoryLifecycleStatus',
        'supervisor.pluginStatus',
        'supervisor.watchdogStatus',
        'supervisor.watchdogTick'
      ]
    )

    // 1. homelabOverview
    const ov = await fake.handlers.get('supervisor.homelabOverview')({})
    assert.equal(ov.ok, true)
    assert.equal(ov.source, 'homelab-os')
    assert.deepEqual(ov.overview, { hosts: 12 })

    // 2. homelabCall rejects non-allowlisted tool
    const blocked = await fake.handlers.get('supervisor.homelabCall')({ tool: 'machine_power', args: { host: 'gen8' } })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.errorCode, 'TOOL_NOT_ALLOWLISTED')
    assert.equal(mcpCalls, 0)

    // homelabCall allows read-only tool
    const okCall = await fake.handlers.get('supervisor.homelabCall')({ tool: 'nas_status', args: { host: 'ha500' } })
    assert.equal(okCall.ok, true)
    assert.equal(mcpCalls, 1)

    // 3. memoryLifecycleStatus is fail-open even when LanceDB offline
    const status = await fake.handlers.get('supervisor.memoryLifecycleStatus')({})
    assert.equal(status.ok, true)
    assert.equal(status.queue.pending, 1)
    assert.ok(status.queue.path.endsWith('memory-queue.jsonl'))
    assert.equal(status.lancedb.ok, false)
    assert.equal(status.decay.counts.archive, 1)
    assert.equal(typeof status.checkedAt, 'number')

    // 4. memoryLifecycleProcess defaults dryRun=true (queue stays untouched!)
    const dryRes = await fake.handlers.get('supervisor.memoryLifecycleProcess')({})
    assert.equal(dryRes.ok, true)
    assert.equal(dryRes.dryRun, true)
    assert.equal(dryRes.processed, 1)
    assert.equal(loadMemoryQueue(tmpDir).length, 1, 'default dryRun=true must NOT mutate queue')

    // Explicit dryRun: false commits and drains queue
    const commitRes = await fake.handlers.get('supervisor.memoryLifecycleProcess')({ dryRun: false })
    assert.equal(commitRes.ok, true)
    assert.equal(commitRes.dryRun, false)
    assert.equal(commitRes.processed, 1)
    assert.equal(loadMemoryQueue(tmpDir).length, 0, 'dryRun:false must drain processed queue items')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v18.0 Domain C wiring & LOC invariants', () => {
  const read = (rel) => fs.readFileSync(path.join(PLUGIN_ROOT, 'worker', 'orchestrator', rel), 'utf8')
  const lineCount = (src) => src.split(/\r?\n/).length

  const rpcRegistry = read('rpc-registry.mjs')
  const turnExecutor = read('turn-executor.mjs')
  const supervisorChat = read('supervisor-chat.mjs')
  const homelabRpc = read('homelab-rpc.mjs')

  assert.ok(lineCount(rpcRegistry) <= 1400, `rpc-registry.mjs exceeded 1400 lines (${lineCount(rpcRegistry)})`)
  assert.ok(lineCount(turnExecutor) <= 1400, `turn-executor.mjs exceeded 1400 lines (${lineCount(turnExecutor)})`)
  assert.ok(lineCount(homelabRpc) <= 320, `homelab-rpc.mjs exceeded 320 lines (${lineCount(homelabRpc)})`)

  assert.match(rpcRegistry, /registerHomelabHandlers\(ctx\)/)
  assert.match(supervisorChat, /fleetProber\s*=\s*probeFleetWithHomelabOs/)
  assert.match(turnExecutor, /a\.action === 'homelab'/)
  assert.match(turnExecutor, /opAct\.action === 'homelab'/)
})
