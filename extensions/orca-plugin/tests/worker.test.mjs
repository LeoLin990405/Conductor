import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { extractStructuredTraceEvents } from '../worker/orchestrator/freehand-runtime.mjs'
import activate, {
  computeStatusBarPayload,
  createWorkerRuntime,
  deactivate,
  sanitizeErrorText
} from '../worker/main.mjs'

function makeMockOrca() {
  const handlers = new Map()
  const commands = new Map()
  const events = new Map()
  const hooks = new Map()
  const statusItems = []
  const panelPosts = []
  const hostCalls = []

  const orca = {
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn)
        return { dispose: () => handlers.delete(name) }
      },
      post: (ev, payload) => {
        panelPosts.push({ ev, payload })
      }
    },
    commands: {
      register: (id, fn) => {
        commands.set(id, fn)
        return { dispose: () => commands.delete(id) }
      }
    },
    events: {
      on: (ev, fn) => {
        events.set(ev, fn)
        return { dispose: () => events.delete(ev) }
      }
    },
    hooks: {
      on: (ev, fn) => {
        hooks.set(ev, fn)
        return { dispose: () => hooks.delete(ev) }
      }
    },
    statusBar: {
      setItem: async (item) => {
        statusItems.push(item)
      }
    },
    settings: {
      get: async () => true,
      onDidChange: () => ({ dispose: () => {} })
    },
    host: {
      has: () => true,
      call: async (method, params) => {
        hostCalls.push({ method, params })
        if (method === 'workspace.readContext') {
          return { workspaceId: 'ws-1', displayName: 'main', branch: 'main' }
        }
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-1', path: '/tmp/DemoApp', project: 'DemoApp', branch: 'main', focused: true }] }
        }
        if (method === 'agents.list') return { agents: [] }
        if (method === 'editor.open') return { opened: true }
        return { ok: true }
      }
    }
  }

  return { orca, handlers, commands, events, hooks, statusItems, panelPosts, hostCalls }
}

test('v6.0.0 computeStatusBarPayload & sanitizeErrorText reflect pure DSH Super-Agent states without legacy :8000', () => {
  assert.match(sanitizeErrorText('Authorization: Bearer sk-secret-123456789'), /\[REDACTED\]/)

  const idle = computeStatusBarPayload({ superAgentStatus: { readyAgents: 11, availableAgents: 13 } })
  assert.equal(idle.text, 'Super 11/13')

  const attention = computeStatusBarPayload({
    superAgentStatus: { attentionCount: 2, needsAnswerCount: 1, needsReviewCount: 1 }
  })
  assert.equal(attention.text, 'Super 2待决')
  assert.equal(attention.icon, 'bell')
  assert.equal(attention.tone, 'warning')

  const running = computeStatusBarPayload({ superAgentStatus: { runningWorkers: 1 } })
  assert.equal(running.text, 'Super 1跑')
  assert.equal(running.tone, 'accent')

  const tripped = computeStatusBarPayload({ superAgentStatus: { breakerTripped: true, breakerReason: 'all depleted' } })
  assert.equal(tripped.text, 'Super 熔断!')
  assert.equal(tripped.tone, 'danger')
})

test('v6.0.0 extractStructuredTraceEvents parses DSH Worker Computer live steps and dedupes cleanly', () => {
  const sample = [
    '[sa-worker] agent=claude (Claude, vendor=anthropic, mode=build, effort=xhigh)',
    '读取 worker/supervisor-chat.mjs',
    '读取 worker/supervisor-chat.mjs',
    '编辑 worker/main.mjs',
    '$ npm test',
    'ℹ pass 105',
    'VERDICT: APPROVE'
  ].join('\n')

  const events = extractStructuredTraceEvents(sample)
  assert.equal(events.length, 6, 'duplicate read line should be deduped')
  assert.equal(events[0].kind, 'meta')
  assert.equal(events[1].kind, 'read')
  assert.equal(events[2].kind, 'edit')
  assert.equal(events[3].kind, 'bash')
  assert.equal(events[4].kind, 'test')
  assert.equal(events[5].kind, 'verdict')
})

test('v6.0.0 pure Orca-native worker runtime registers all DSH RPCs, commands, hooks & cleans up on stop', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v600-worker-'))
  const { orca, handlers, commands, events, hooks, statusItems } = makeMockOrca()

  const rt = createWorkerRuntime(orca, {
    superAgentStorePath: path.join(tmp, 'missions.json'),
    supervisorThreadsPath: path.join(tmp, 'threads.json'),
    disablePoller: true
  })

  await rt.start()

  // Core DSH Super-Agent & Auto-Scheduler RPCs present; zero legacy 8000 RPCs
  for (const rpc of [
    'conductor.workbench.open',
    'supervisor.snapshot',
    'supervisor.send',
    'supervisor.confirmDispatch',
    'supervisor.promoteRule',
    'supervisor.exportDecisionDataset',
    'supervisor.probeDecisionModel',
    'sched.snapshot'
  ]) {
    assert.ok(handlers.has(rpc), `missing required RPC ${rpc}`)
  }
  assert.equal(handlers.has('conductor.daemon.up'), false, 'legacy daemon RPC must be removed')
  assert.equal(commands.has('conductor.workbench.open'), true)
  assert.equal(commands.has('conductor.mode.toggle'), false, 'legacy super-mode command must be removed')
  assert.equal(events.has('workspace.changed'), true)
  assert.equal(hooks.has('workspace.create.after'), true)
  assert.ok(statusItems.length >= 1)

  const snap = await handlers.get('supervisor.snapshot')({})
  assert.equal(snap.mode, 'freehand-single-pane-supervisor')
  assert.equal(snap.architecture, 'dsh-superagent')

  const probe = await handlers.get('supervisor.probeDecisionModel')({})
  assert.equal(typeof probe.activeEngine, 'string')

  await rt.stop()
  assert.equal(handlers.size, 0, 'all disposables must clean up on stop')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v6.0.0 default activate() and deactivate() smoke lifecycle', async () => {
  const { orca, handlers } = makeMockOrca()
  await activate(orca)
  assert.ok(handlers.has('supervisor.snapshot'))
  await deactivate()
  assert.equal(handlers.size, 0)
})
