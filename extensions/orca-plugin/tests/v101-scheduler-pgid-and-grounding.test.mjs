import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_STALL_THRESHOLD_MS,
  probeScratchActivity
} from '../worker/orchestrator/event-scheduler.mjs'
import { probeProcessGroupActivity } from '../worker/orchestrator/freehand-runtime.mjs'
import { applyApprovedDispatchOverrides } from '../worker/orchestrator/chat-routing-helpers.mjs'
import { evaluateResponseGrounding } from '../worker/decision/systemone-engine.mjs'
import { resolveFreehandSlashPreflight } from '../worker/orchestrator/freehand-slash.mjs'
import { parseSlashInput } from '../worker/runtime/cli-runner.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

test('v10.1 Bug #1A: DEFAULT_STALL_THRESHOLD_MS is 300s and probeScratchActivity ignores sibling files in shared scratchDir', () => {
  assert.equal(DEFAULT_STALL_THRESHOLD_MS, 300_000)

  const sharedScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v101-scratch-'))
  try {
    const myOut = path.join(sharedScratch, 'p0-s3.md')
    const siblingOut = path.join(sharedScratch, 'p0-s1.md')
    fs.writeFileSync(myOut, 'initial\n', 'utf8')

    const before = probeScratchActivity(sharedScratch, myOut)
    assert.equal(before.totalBytes, Buffer.byteLength('initial\n', 'utf8'))

    // Writing a large sibling file into the same shared scratchDir must NOT touch this job's activity!
    fs.writeFileSync(siblingOut, 'X'.repeat(8192), 'utf8')
    const afterSibling = probeScratchActivity(sharedScratch, myOut)
    assert.equal(afterSibling.totalBytes, before.totalBytes, 'sibling file in shared scratchDir must not inflate this job bytes')
    assert.equal(afterSibling.maxMtimeMs, before.maxMtimeMs, 'sibling file in shared scratchDir must not reset this job mtime')

    // Writing to this job's own output file DOES register activity
    fs.writeFileSync(myOut, 'initial\nprogress update\n', 'utf8')
    const afterOwn = probeScratchActivity(sharedScratch, myOut)
    assert.ok(afterOwn.totalBytes > before.totalBytes)
  } finally {
    fs.rmSync(sharedScratch, { recursive: true, force: true })
  }
})

test('v10.1 Bug #1B & #2: probeProcessGroupActivity walks nested detached PGID_B descendants and sa-worker traps SIGTERM', async () => {
  if (process.platform === 'win32') return

  // Verify bin/sa-worker installs SIGTERM/SIGINT traps and forwards signal into runHeadlessWorker
  const saWorkerSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, '../bin/sa-worker'),
    'utf8'
  )
  assert.match(saWorkerSrc, /process\.on\('SIGTERM'/)
  assert.match(saWorkerSrc, /signal:\s*workerAbort\.signal/)

  // Spawn detached parent (PGID_A) -> spawns detached child (PGID_B) running brief CPU loop
  const childPidFile = path.join(os.tmpdir(), `cond-v101-pgid-${process.pid}-${Date.now()}.pid`)
  const script = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const nested = spawn(process.execPath, ['-e', 'const end = Date.now() + 5000; let x = 0; while (Date.now() < end) { x += Math.sqrt(x + 1); }'], { detached: true, stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(nested.pid));
    process.on('SIGTERM', () => { try { process.kill(-nested.pid, 'SIGKILL'); } catch {} process.exit(143); });
    setTimeout(() => {}, 10000);
  `
  const parent = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' })
  try {
    // Wait until nested detached child starts
    const waitStart = Date.now()
    while (!fs.existsSync(childPidFile) && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(fs.existsSync(childPidFile), 'nested detached child pid file should exist')
    const nestedPid = Number(fs.readFileSync(childPidFile, 'utf8').trim())
    assert.ok(nestedPid > 0)

    // Linux `ps -eo time=` has 1-second integer resolution (00:00:00), whereas macOS has centiseconds;
    // poll briefly so both platforms observe non-zero CPU from the nested detached child.
    let probe = { procCount: 0, cpuSec: 0 }
    const cpuDeadline = Date.now() + 2500
    while (Date.now() < cpuDeadline) {
      await new Promise((r) => setTimeout(r, 250))
      probe = await probeProcessGroupActivity(parent.pid)
      if (probe.procCount >= 2 && probe.cpuSec > 0) break
    }
    assert.ok(probe.procCount >= 2, `expected BFS probe to count parent + detached PGID_B child (>=2), got ${probe.procCount}`)
    assert.ok(probe.cpuSec > 0, `expected non-zero CPU from nested detached child, got ${probe.cpuSec}`)

    // Sending SIGTERM to parent PGID triggers trap which cleans up nested PGID_B child too
    process.kill(-parent.pid, 'SIGTERM')
    await new Promise((r) => setTimeout(r, 300))
    let nestedAlive = true
    try {
      process.kill(nestedPid, 0)
    } catch {
      nestedAlive = false
    }
    assert.equal(nestedAlive, false, 'nested detached PGID_B child must be terminated when parent receives SIGTERM')
  } finally {
    try {
      if (fs.existsSync(childPidFile)) {
        const npid = Number(fs.readFileSync(childPidFile, 'utf8').trim())
        if (npid > 0) {
          try { process.kill(-npid, 'SIGKILL') } catch {}
        }
        fs.unlinkSync(childPidFile)
      }
    } catch {}
    try { process.kill(-parent.pid, 'SIGKILL') } catch {}
  }
})

test('v10.1 Bug #3: Policy A stall wakeup is NOT dropped by job.status === cancelled guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v101-wakeup-'))
  const storePath = path.join(tmpDir, 'threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  fs.mkdirSync(threadsBaseDir, { recursive: true })

  // Verify the runtime source guard allows `_stalledTerminated` / `job.stalled` wakeups through
  const supSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, '../worker/orchestrator/supervisor-chat.mjs'),
    'utf8'
  )
  assert.match(
    supSrc,
    /const isStallWakeup = Boolean\(job\?\._stalledTerminated \|\| eventMeta\?\.kind === 'job\.stalled'\)/
  )
  assert.match(
    supSrc,
    /if \(stopped \|\| !job \|\| \(job\.status === 'cancelled' && !isStallWakeup\)\) return/
  )
  assert.match(supSrc, /mode:\s*isStallWakeup \? 'stall_wakeup' : 'async_wakeup'/)

  // Also ensure createSupervisorChatManager boots & stops cleanly with updated scheduler wiring
  const rt = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent: {
      getSnapshot: () => ({ roster: [], policy: {}, worktrees: [] })
    },
    externalSyncIntervalMs: 0
  })
  try {
    const snap = rt.getSnapshot()
    assert.ok(snap && typeof snap === 'object')
  } finally {
    rt.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v10.1 Bug #4: applyApprovedDispatchOverrides stamps exact _resolvedAgent/_resolvedModel across 4-vendor batch', () => {
  const specs = [
    { agentId: 'claude', model: 'sonnet', label: '产线1' },
    { agentId: 'codex', model: '', label: '产线2' },
    { agentId: 'glm-53', model: '', label: '产线3' },
    { agentId: 'step-5', model: 'stepfun/step-5', label: '产线4' }
  ]
  const bashActions = specs.map((s) => ({
    label: s.label,
    command: `sa-worker --agent auto --role implement --mode build --effort high "${s.label}"`,
    _resolvedAgent: 'stale-agent'
  }))
  const approvalItems = specs.map((s, idx) => ({
    index: idx,
    isWorker: true,
    role: 'implement',
    agentId: s.agentId,
    model: s.model,
    mode: 'build',
    effort: 'high',
    context: 'large',
    routingAuthority: 'nemotron-local'
  }))

  const { approvedBashActions } = applyApprovedDispatchOverrides({
    bashActions,
    approvalItems,
    items: []
  })

  assert.deepEqual(
    approvedBashActions.map((a) => a._resolvedAgent),
    ['claude', 'codex', 'glm-53', 'step-5'],
    'each approved action must carry its exact approved _resolvedAgent'
  )
  assert.deepEqual(
    approvedBashActions.map((a) => a._requestedAgent),
    ['claude', 'codex', 'glm-53', 'step-5']
  )
  assert.equal(approvedBashActions[0]._resolvedModel, 'sonnet')
  assert.equal(approvedBashActions[3]._resolvedModel, 'stepfun/step-5')
})

test('v10.1 Bug #5: evaluateResponseGrounding omits empty changedFiles[] and preserves 3600-char outputTail', async () => {
  let capturedBody = null
  const mockFetch = async (_url, opts) => {
    capturedBody = JSON.parse(opts.body)
    return {
      ok: true,
      json: async () => ({
        answers: { grounded: { noul: 0.94 } }
      })
    }
  }
  const longOutput = 'HEAD_COMMIT=7438aa3a\n' + 'A'.repeat(3000) + '\nTAIL_PASS=223_passed'
  const res = await evaluateResponseGrounding({
    mode: 'shadow',
    policy: {
      decisionBackend: 'local-http',
      decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
      decisionModel: 'nemotron-test'
    },
    executionFacts: [
      {
        title: '产线1 OKF导出安全',
        worker: 'Claude',
        status: 'done',
        exitCode: 0,
        changedFiles: [],
        outputTail: longOutput
      }
    ],
    draftReply: '产线1已完成，commit 7438aa3a，223 passed。',
    fetchImpl: mockFetch
  })

  assert.equal(res.status, 'PASS')
  assert.ok(capturedBody?.state?.execution_facts?.length === 1)
  const sentFact = capturedBody.state.execution_facts[0]
  assert.equal('changedFiles' in sentFact, false, 'empty changedFiles[] must be omitted so isolated-worktree commits are not falsely penalized')
  assert.ok(sentFact.outputTail.length > 3000, 'outputTail should preserve up to 3600 chars')
  assert.match(sentFact.outputTail, /TAIL_PASS=223_passed/)
})

test('v10.1 Bug #6: resolveFreehandSlashPreflight accepts multiline /goal /swarm\\n... while keeping INV-CLI-2 fail-closed', () => {
  const multi = resolveFreehandSlashPreflight({
    text: '/goal /swarm\n\n修复 memfw v0.8.4 的 4 项 P0 缺陷\n1. OKF 安全',
    roster: []
  })
  assert.equal(multi.active, true)
  assert.equal(multi.ok, true, `expected multiline /goal /swarm to succeed, got error: ${multi.error}`)
  assert.equal(multi.modifiers.goal, true)
  assert.equal(multi.modifiers.swarm, true)
  assert.match(multi.args || multi.directive || '', /修复 memfw/)

  // Shell injection must still fail closed!
  const injected = resolveFreehandSlashPreflight({
    text: '/goal /review;rm -rf /\nhello',
    roster: []
  })
  assert.equal(injected.active, true)
  assert.equal(injected.ok, false)

  // Low-level parseSlashInput INV-CLI-2 contract remains untouched
  const rawNewline = parseSlashInput('/review\nwhoami')
  assert.equal(rawNewline.isSlash, false)
  assert.equal(rawNewline.rejectedReason, 'invalid_command_syntax')
})
