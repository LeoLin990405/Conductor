/**
 * tests/v120-orchestrator-modular.test.mjs — Conductor v12.0 Orchestrator Modularization,
 * Pure Dispatcher v2 Turn Executor Wiring & DET-06 Lifecycle Deduplication Tests.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { auditThreadEvents } from '../worker/decision/index.mjs'
import * as asyncJobPlane from '../worker/orchestrator/async-job-plane.mjs'
import * as brainTransport from '../worker/orchestrator/brain-transport.mjs'
import * as chatRoutingHelpers from '../worker/orchestrator/chat-routing-helpers.mjs'
import {
  appendThreadEvent,
  backfillThreadEventsIfNeeded,
  readThreadEvents
} from '../worker/orchestrator/chat-store.mjs'
import * as dispatchPlanner from '../worker/orchestrator/dispatch-planner.mjs'
import * as gitEvidence from '../worker/orchestrator/git-evidence.mjs'
import * as memfwBridge from '../worker/orchestrator/memfw-bridge.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'
import * as threadLifecycle from '../worker/orchestrator/thread-lifecycle.mjs'
import * as turnExecutor from '../worker/orchestrator/turn-executor.mjs'
import * as wakeupSupervision from '../worker/orchestrator/wakeup-supervision.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ORCH_DIR = path.resolve(__dirname, '../worker/orchestrator')

function makeTmpDir(prefix = 'cond-v120-orch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockSuperAgent(repoDir) {
  return {
    refreshEnvironment: async () => {},
    getSnapshot: () => ({
      roster: [
        {
          id: 'claude',
          label: 'Claude',
          orcaAgent: 'claude',
          vendor: 'anthropic',
          available: true,
          depleted: false,
          remainingPct: 85,
          tier: 'flagship',
          roles: ['architect', 'implement', 'review', 'debug', 'research'],
          defaultModel: 'claude-opus-4-6'
        },
        {
          id: 'codex',
          label: 'Codex',
          orcaAgent: 'codex',
          vendor: 'openai',
          available: true,
          depleted: false,
          remainingPct: 82,
          tier: 'flagship',
          roles: ['architect', 'implement', 'review', 'debug', 'research'],
          defaultModel: 'gpt-5.4'
        }
      ],
      worktrees: [
        {
          id: 'wt-demo',
          path: repoDir,
          displayName: 'demo-repo',
          folderName: 'demo-repo',
          remoteRepoName: 'demo-repo',
          branch: 'main',
          active: true
        }
      ],
      projects: [],
      policy: {
        confirmBeforeDispatch: 'off',
        decisionHarness: {
          guard: 'off',
          supervision: 'off',
          grounding: 'off',
          memoryGate: 'off',
          contextReadiness: 'off'
        }
      },
      circuitBreaker: { tripped: false }
    })
  }
}

async function waitUntilSettled(mgr, threadId, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const snap = mgr.getSnapshot(threadId)
    const last = snap.activeThread?.messages?.at(-1)
    if (last && last.role === 'assistant' && !['thinking', 'delegating'].includes(last.status)) {
      return snap
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  return mgr.getSnapshot(threadId)
}

// ---------------------------------------------------------------------------
// 1. Line-Count Caps & 8 Extracted Modules + Zero Circular Imports
// ---------------------------------------------------------------------------

test('v12.0 orchestrator modularization: line-count guards and all 8 extracted modules load cleanly with zero cycles', () => {
  const supPath = path.join(ORCH_DIR, 'supervisor-chat.mjs')
  const helperPath = path.join(ORCH_DIR, 'chat-routing-helpers.mjs')
  const supLines = fs.readFileSync(supPath, 'utf8').split('\n').length
  const helperLines = fs.readFileSync(helperPath, 'utf8').split('\n').length

  assert.ok(supLines <= 1400, `Expected supervisor-chat.mjs <= 1400 lines, got ${supLines}`)
  assert.ok(helperLines <= 300, `Expected chat-routing-helpers.mjs <= 300 lines, got ${helperLines}`)
  assert.ok(helperLines >= 100, `Expected chat-routing-helpers.mjs >= 100 lines for v8.3 compat, got ${helperLines}`)

  const extractedModules = [
    'git-evidence.mjs',
    'brain-transport.mjs',
    'dispatch-planner.mjs',
    'wakeup-supervision.mjs',
    'turn-executor.mjs',
    'async-job-plane.mjs',
    'thread-lifecycle.mjs',
    'memfw-bridge.mjs'
  ]
  for (const modName of extractedModules) {
    const full = path.join(ORCH_DIR, modName)
    assert.equal(fs.existsSync(full), true, `missing extracted orchestrator module: ${modName}`)
  }

  // Spot-check exports & referential identity through chat-routing-helpers barrel
  assert.equal(typeof gitEvidence.readGitDiffStat, 'function')
  assert.equal(typeof gitEvidence.readBestDiskEvidence, 'function')
  assert.equal(chatRoutingHelpers.readGitDiffStat, gitEvidence.readGitDiffStat)
  assert.equal(chatRoutingHelpers.callSupervisorBrain, brainTransport.callSupervisorBrain)
  assert.equal(chatRoutingHelpers.analyzeParallelBatchPlan, dispatchPlanner.analyzeParallelBatchPlan)
  assert.equal(chatRoutingHelpers.resolveUnifiedWorkerDispatch, dispatchPlanner.resolveUnifiedWorkerDispatch)
  assert.equal(chatRoutingHelpers.buildGroundingExecutionFacts, wakeupSupervision.buildGroundingExecutionFacts)
  assert.equal(chatRoutingHelpers.runWakeupSupervisionCheck, wakeupSupervision.runWakeupSupervisionCheck)
  assert.equal(typeof chatRoutingHelpers.createDeltaCoalescer, 'function')
  assert.equal(typeof turnExecutor.createTurnExecutor, 'function')
  assert.equal(typeof asyncJobPlane.createAsyncJobPlane, 'function')
  assert.equal(typeof threadLifecycle.createThreadLifecycle, 'function')
  assert.equal(typeof memfwBridge.createMemfwBridge, 'function')

  // Static DFS cycle detector across ALL sibling modules in worker/orchestrator/
  const allFiles = fs.readdirSync(ORCH_DIR).filter((f) => f.endsWith('.mjs'))
  const graph = new Map()
  const IMPORT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+\.mjs)['"]/g
  for (const f of allFiles) {
    const src = fs.readFileSync(path.join(ORCH_DIR, f), 'utf8')
    const deps = new Set()
    for (const m of src.matchAll(IMPORT_RE)) {
      deps.add(m[1].replace(/^\.\//, ''))
    }
    graph.set(f, [...deps])
  }

  const visited = new Set()
  const inStack = new Set()
  const cycles = []
  function dfs(node, trail) {
    visited.add(node)
    inStack.add(node)
    for (const dep of graph.get(node) || []) {
      if (inStack.has(dep)) {
        cycles.push([...trail, dep].join(' -> '))
      } else if (!visited.has(dep) && graph.has(dep)) {
        dfs(dep, [...trail, dep])
      }
    }
    inStack.delete(node)
  }
  for (const f of allFiles) {
    if (!visited.has(f)) dfs(f, [f])
  }
  assert.deepEqual(cycles, [], `Circular imports detected in worker/orchestrator/: ${cycles.join('; ')}`)
})

// ---------------------------------------------------------------------------
// 2. Pure Dispatcher v2: In-Process `board` & `memory` (Zero Shell Spawn!)
// ---------------------------------------------------------------------------

test('v12.0 turn-executor: executes board & memory primitives in-process with ZERO shell spawn', async () => {
  const tmpDir = makeTmpDir('cond-v120-inproc-')
  const repoDir = path.join(tmpDir, 'demo-repo')
  fs.mkdirSync(repoDir, { recursive: true })

  let shellSpawns = 0
  let brainStep = 0
  const seenLoopPrompts = []
  const searchedQueries = []

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'super-threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    superAgent: makeMockSuperAgent(repoDir),
    diffStatReader: async () => '',
    workspaceBriefReader: () => 'demo-repo brief',
    memfwRecaller: null,
    skillHubRecaller: null,
    externalSyncIntervalMs: 0,
    memfwBridge: {
      recall: async ({ query }) => {
        searchedQueries.push(query)
        return {
          ok: true,
          count: 1,
          items: [{ id: 'mem_120', title: 'Modular Rule', excerpt: 'Use in-process primitives' }]
        }
      },
      health: async () => ({ ok: true })
    },
    bashRunner: async () => {
      shellSpawns += 1
      return { ok: true, exitCode: 0, output: 'unexpected shell spawn', elapsedMs: 10 }
    },
    fetchImpl: async (_url, opts) => {
      brainStep += 1
      const body = JSON.parse(opts.body)
      const lastUser = body.messages.filter((m) => m.role === 'user').at(-1)?.content || ''
      seenLoopPrompts.push(lastUser)

      let replyJson
      if (brainStep === 1) {
        replyJson = JSON.stringify({
          action: 'board',
          op: 'put',
          kind: 'finding',
          key: 'arch_check',
          value: 'All 8 orchestrator modules are acyclic.'
        })
      } else if (brainStep === 2) {
        replyJson = JSON.stringify({
          action: 'board',
          op: 'brief'
        })
      } else if (brainStep === 3) {
        replyJson = JSON.stringify({
          action: 'memory',
          op: 'append',
          content: '- Confirmed zero-shell board & memory execution.'
        })
      } else if (brainStep === 4) {
        replyJson = JSON.stringify({
          action: 'memory',
          op: 'search_memfw',
          query: 'modular rule',
          limit: 4
        })
      } else {
        replyJson = JSON.stringify({
          action: 'reply',
          content: '已在进程内完成看板写入、记忆追加与 memfw 检索，全程零 shell 启动。'
        })
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ choices: [{ message: { content: replyJson } }] })
      }
    }
  })

  try {
    const sent = await mgr.sendMessage({ text: '检查架构看板并更新线程记忆' })
    const snap = await waitUntilSettled(mgr, sent.threadId)
    const lastMsg = snap.activeThread.messages.at(-1)

    assert.equal(lastMsg.status, 'done')
    assert.match(lastMsg.content, /全程零 shell 启动/)
    assert.equal(shellSpawns, 0, 'in-process board/memory ops must NEVER spawn a shell')
    assert.ok(seenLoopPrompts.some((p) => p.includes('[BOARD op=put ok=true]')))
    assert.ok(seenLoopPrompts.some((p) => p.includes('[BOARD op=brief ok=true]') && p.includes('arch_check')))
    assert.ok(seenLoopPrompts.some((p) => p.includes('[MEMORY op=append ok=true]')))
    assert.ok(seenLoopPrompts.some((p) => p.includes('[MEMORY op=search_memfw ok=true]') && p.includes('Modular Rule')))
    assert.deepEqual(searchedQueries, ['modular rule'])

    // Verify memory was actually written to disk in-process
    const mem = mgr.readMemory(sent.threadId)
    assert.match(mem.content, /Confirmed zero-shell board & memory execution/)

    // Verify dispatcher.op audit events were logged
    const evs = mgr.readEvents(sent.threadId, { limit: 40 })
    const dispOps = evs.events.filter((e) => e.type === 'dispatcher.op')
    assert.equal(dispOps.length, 4)
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Pure Dispatcher v2: Structured `dispatch_worker` & Strict Raw-Bash Guard
// ---------------------------------------------------------------------------

test('v12.0 turn-executor: compiles structured dispatch_worker and steers blocked raw bash in strict mode', async () => {
  const tmpDir = makeTmpDir('cond-v120-dispatch-')
  const repoDir = path.join(tmpDir, 'demo-repo')
  fs.mkdirSync(repoDir, { recursive: true })

  const executedCommands = []
  let brainStep = 0
  const loopFeedback = []

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'super-threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    superAgent: makeMockSuperAgent(repoDir),
    diffStatReader: async () => '',
    workspaceBriefReader: () => 'demo-repo brief',
    memfwRecaller: null,
    skillHubRecaller: null,
    pureDispatcherStrict: true,
    externalSyncIntervalMs: 0,
    bashRunner: async ({ command }) => {
      executedCommands.push(command)
      return {
        ok: true,
        exitCode: 0,
        output: '[sa-worker] agent=claude (Claude)\nStructured worker finished cleanly with 12 tests passed.',
        elapsedMs: 42
      }
    },
    fetchImpl: async (_url, opts) => {
      brainStep += 1
      const body = JSON.parse(opts.body)
      const lastUser = body.messages.filter((m) => m.role === 'user').at(-1)?.content || ''
      loopFeedback.push(lastUser)

      let replyJson
      if (brainStep === 1) {
        // Legacy raw shell command should be blocked in strict pure-dispatcher mode
        replyJson = JSON.stringify({
          action: 'bash',
          command: 'echo raw-shell-attempt',
          label: 'Raw shell fallback'
        })
      } else if (brainStep === 2) {
        // Structured dispatch_worker primitive compiles cleanly into sa-worker
        replyJson = JSON.stringify({
          action: 'dispatch_worker',
          role: 'research',
          label: '结构化代码调研',
          brief: 'Inspect module boundaries and report findings',
          mode: 'plan',
          effort: 'medium',
          agent: 'claude',
          timeoutSec: 'auto'
        })
      } else {
        replyJson = JSON.stringify({
          action: 'reply',
          content: '结构化 dispatch_worker 已执行完毕，12 tests passed。'
        })
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ choices: [{ message: { content: replyJson } }] })
      }
    }
  })

  try {
    const sent = await mgr.sendMessage({ text: '调研模块边界' })
    const snap = await waitUntilSettled(mgr, sent.threadId)
    const lastMsg = snap.activeThread.messages.at(-1)

    assert.equal(lastMsg.status, 'done')
    assert.match(lastMsg.content, /dispatch_worker/)
    // Raw bash was blocked before hitting bashRunner; only compiled sa-worker ran!
    assert.equal(executedCommands.length, 1)
    assert.match(executedCommands[0], /^sa-worker\b/)
    assert.match(executedCommands[0], /--role research/)
    assert.match(executedCommands[0], /--mode plan/)
    assert.match(executedCommands[0], /Inspect module boundaries/)
    assert.ok(
      loopFeedback.some((f) => f.includes('DISPATCHER_POLICY')),
      'strict mode must steer blocked raw bash back to Brain via DISPATCHER_POLICY'
    )
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. DET-06 `duplicate_lifecycle_event` Regression Test
// ---------------------------------------------------------------------------

test('v12.0 chat-store: eliminates duplicate_lifecycle_event (turn.started & worker.runtime dedup + backfill guard)', () => {
  const baseDir = makeTmpDir('cond-v120-det06-')
  const threadId = 'st_det06_guard'

  try {
    // 1. Live turn.started recorded first
    const ev1 = appendThreadEvent(
      threadId,
      { turnId: 'turn_1', type: 'turn.started', payload: { mode: 'new', userText: 'Run audit' } },
      baseDir
    )
    assert.ok(ev1 && ev1.seq === 1)

    // 2. Duplicate turn.started for same turnId must be rejected (no duplicate row)
    const evDupTurn = appendThreadEvent(
      threadId,
      { turnId: 'turn_1', type: 'turn.started', payload: { mode: 'backfill', userText: 'Run audit' } },
      baseDir
    )
    assert.equal(evDupTurn, null)

    // 3. backfillThreadEventsIfNeeded must NEVER write duplicate turn.started when events.jsonl already exists
    const backfilledExisting = backfillThreadEventsIfNeeded(
      {
        id: threadId,
        messages: [
          { id: 'u1', role: 'user', content: 'Run audit', createdAt: 1000 },
          { id: 'turn_1', role: 'assistant', status: 'done', content: 'Done', createdAt: 1001, finishedAt: 2000 }
        ]
      },
      baseDir
    )
    assert.equal(backfilledExisting, false)

    // 4. worker.runtime deduplication per (turnId, pillKey, agentId, modelUsed)
    const rt1 = appendThreadEvent(
      threadId,
      {
        turnId: 'turn_1',
        type: 'worker.runtime',
        payload: { pillKey: 'fh_1', agentId: 'claude', modelUsed: 'opus', modelSource: 'cli-init' }
      },
      baseDir
    )
    assert.ok(rt1 && rt1.seq === 2)

    const rtDup = appendThreadEvent(
      threadId,
      {
        turnId: 'turn_1',
        type: 'worker.runtime',
        payload: { pillKey: 'fh_1', agentId: 'claude', modelUsed: 'opus', modelSource: 'stream' }
      },
      baseDir
    )
    assert.equal(rtDup, null, 'duplicate worker.runtime for same (turnId, pillKey, agentId, modelUsed) must be skipped')

    // Distinct modelUsed upgrade for same pill IS allowed
    const rtUpgrade = appendThreadEvent(
      threadId,
      {
        turnId: 'turn_1',
        type: 'worker.runtime',
        payload: { pillKey: 'fh_1', agentId: 'claude', modelUsed: 'claude-opus-4-6', modelSource: 'cli-init' }
      },
      baseDir
    )
    assert.ok(rtUpgrade && rtUpgrade.seq === 3)

    appendThreadEvent(
      threadId,
      { turnId: 'turn_1', type: 'turn.completed', payload: { status: 'done' } },
      baseDir
    )

    const { events } = readThreadEvents(threadId, { baseDir, limit: 50 })
    assert.equal(events.filter((e) => e.type === 'turn.started').length, 1)
    assert.equal(events.filter((e) => e.type === 'worker.runtime').length, 2)

    // Verify DET-06 audit detector reports ZERO duplicate_lifecycle_event findings
    const audit = auditThreadEvents(events)
    const det06 = (audit.findings || []).filter((f) => f.ruleId === 'DET-06' || f.code === 'duplicate_lifecycle_event')
    assert.deepEqual(det06, [], `Expected zero DET-06 findings, got: ${JSON.stringify(det06)}`)

    // 5. Backfill on a fresh thread containing duplicate assistant IDs never emits duplicate turn.started
    const threadId2 = 'st_det06_fresh_dup'
    const wrote = backfillThreadEventsIfNeeded(
      {
        id: threadId2,
        messages: [
          { id: 'u1', role: 'user', content: 'first', createdAt: 1000 },
          { id: 'same_turn', role: 'assistant', status: 'done', content: 'a', createdAt: 1001, finishedAt: 1100 },
          { id: 'u2', role: 'user', content: 'second', createdAt: 1200 },
          { id: 'same_turn', role: 'assistant', status: 'done', content: 'b', createdAt: 1201, finishedAt: 1300 }
        ]
      },
      baseDir
    )
    assert.equal(wrote, true)
    const res2 = readThreadEvents(threadId2, { baseDir, limit: 50 })
    assert.equal(res2.events.filter((e) => e.type === 'turn.started' && e.turnId === 'same_turn').length, 1)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})
