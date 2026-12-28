import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { enqueueMemoryCandidate } from '../worker/knowledge/index.mjs'
import {
  readMemoryHandoffStatus,
  runAutoMemoryHandoffCycle,
  startAutoMemoryHandoff
} from '../worker/orchestrator/auto-memory-handoff.mjs'
import { executeInProcessDispatcherOp } from '../worker/orchestrator/dispatcher-ops.mjs'
import { registerHomelabHandlers } from '../worker/orchestrator/homelab-rpc.mjs'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTmp(prefix = 'v192-mem-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('v19.2: auto-memory-handoff consolidates queue, exports bundle, preserves non-empty bundle, and persists 0600 status', async () => {
  const tmp = makeTmp()
  try {
    const memDir = path.join(tmp, 'mem-base')
    const handoffDir = path.join(tmp, 'handoff')
    const threadsDir = path.join(tmp, 'threads')
    fs.mkdirSync(threadsDir, { recursive: true })
    enqueueMemoryCandidate(memDir, {
      title: 'Retry backoff policy',
      text: 'Always use bounded exponential backoff when retrying transient network calls.',
      taskId: 't_1',
      kind: 'lesson'
    })

    let exportCall = 0
    const mockExport = async () => {
      exportCall += 1
      if (exportCall === 1) {
        return {
          ok: true,
          threadCount: 1,
          turns: [{ threadId: 't_1', turnId: 'm_1' }],
          signals: [{ threadId: 't_1', type: 'lesson', summary: 'Use bounded backoff' }],
          withheldCount: 0,
          dreamSummary: { distillReadyCount: 1 },
          errors: []
        }
      }
      return {
        ok: true,
        threadCount: 1,
        turns: [],
        signals: [],
        withheldCount: 0,
        dreamSummary: { distillReadyCount: 0 },
        errors: []
      }
    }

    const r1 = await runAutoMemoryHandoffCycle({
      threadsBaseDir: threadsDir,
      handoffDir,
      memoryBaseDir: memDir,
      dryRun: false,
      deps: {
        checkLanceDbHealth: async () => ({ ok: false }),
        exportAllThreadsToBridge: mockExport
      }
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.summary.bundleWritten, true)
    assert.equal(r1.summary.exportedSignals, 1)
    assert.equal(r1.summary.distillReadyCount, 1)
    const signalsPath = path.join(handoffDir, 'dream-signals.jsonl')
    const firstBody = fs.readFileSync(signalsPath, 'utf8')
    assert.ok(firstBody.includes('Use bounded backoff'))

    // Second tick with 0 new events must NOT overwrite existing bundle
    const r2 = await runAutoMemoryHandoffCycle({
      threadsBaseDir: threadsDir,
      handoffDir,
      memoryBaseDir: memDir,
      dryRun: false,
      deps: {
        checkLanceDbHealth: async () => ({ ok: false }),
        exportAllThreadsToBridge: mockExport
      }
    })
    assert.equal(r2.ok, true)
    assert.equal(r2.summary.bundleWritten, false)
    assert.equal(fs.readFileSync(signalsPath, 'utf8'), firstBody)

    const status = readMemoryHandoffStatus({ handoffDir, memoryBaseDir: memDir })
    assert.equal(status.lastStatusOk, true)
    assert.ok(status.lastRunAt > 0)
    const mode = fs.statSync(path.join(handoffDir, 'status.json')).mode & 0o777
    assert.equal(mode, 0o600)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v19.2: startAutoMemoryHandoff respects policy disabled, paused flag, and stops cleanly', async () => {
  const tmp = makeTmp('v192-sched-')
  try {
    const hDisabled = startAutoMemoryHandoff({
      disablePoller: true,
      getPolicy: () => ({ autoMemoryHandoff: false }),
      handoffDir: tmp,
      memoryBaseDir: tmp
    })
    const resDisabled = await hDisabled.runTick()
    assert.equal(resDisabled.skipped, true)
    assert.equal(resDisabled.reason, 'DISABLED')
    hDisabled.stop()

    const hPaused = startAutoMemoryHandoff({
      disablePoller: true,
      isPaused: () => true,
      handoffDir: tmp,
      memoryBaseDir: tmp
    })
    const resPaused = await hPaused.runTick()
    assert.equal(resPaused.skipped, true)
    assert.equal(resPaused.reason, 'PAUSED')
    hPaused.stop()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v19.2: dispatcher-ops memory status/enqueue/handoff & homelab-rpc handoff handlers work in-process', async () => {
  const tmp = makeTmp('v192-ops-')
  try {
    const st1 = await executeInProcessDispatcherOp(
      { action: 'memory', op: 'status' },
      { threadId: 'th_1', threadsBaseDir: tmp, homelabDeps: { memoryBaseDir: tmp } }
    )
    assert.equal(st1.ok, true)
    assert.ok(st1.output.includes('queuePending'))

    const enq = await executeInProcessDispatcherOp(
      { action: 'memory', op: 'enqueue', title: 'Cache invalidation rule', content: 'Invalidate derived indexes when manifest headHash changes.' },
      { threadId: 'th_1', threadsBaseDir: tmp, homelabDeps: { memoryBaseDir: tmp } }
    )
    assert.equal(enq.ok, true)

    const ho = await executeInProcessDispatcherOp(
      { action: 'memory', op: 'handoff' },
      { threadId: 'th_1', threadsBaseDir: tmp, homelabDeps: { memoryBaseDir: tmp } }
    )
    assert.equal(ho.ok, true)

    const handlers = new Map()
    registerHomelabHandlers({
      orca: { panels: { handle: (name, fn) => { handlers.set(name, fn); return { dispose() {} } } } },
      trackDisposable: () => {},
      memoryBaseDir: tmp,
      threadsBaseDir: tmp
    })
    assert.ok(handlers.has('supervisor.memoryHandoffStatus'))
    assert.ok(handlers.has('supervisor.memoryHandoffRun'))
    const rpcSt = await handlers.get('supervisor.memoryHandoffStatus')({})
    assert.equal(rpcSt.ok, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v19.2: TopBar exposes interactive Ponytail lite/full/ultra switcher wired to onSavePolicy', () => {
  const topBar = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor/src/components/TopBar.tsx'), 'utf8')
  const app = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor/src/App.tsx'), 'utf8')
  assert.ok(topBar.includes('Popover.Trigger') && topBar.includes('fd-ponytail-popover'))
  assert.ok(topBar.includes('onSavePolicy?.({ ponytailLevel: lvl })'))
  assert.ok(app.includes('onSavePolicy={(patch) => actions.handleSavePolicy(patch)}'))
})
