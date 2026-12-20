/**
 * tests/v108-sliding-liveness-watchdog.test.mjs — Conductor v10.8.0
 *
 * Covers:
 *   1. `zcode` (`glm-53`) `--output-format stream-json` command spec, `zcode-stream-json` event
 *      parsing (streaming deltas, tool updates, errors, terminal `result`), and incomplete-stream guard.
 *   2. `parsePsCpuSeconds` & live `probeChildProcessTreeCpu` POSIX process-tree CPU probing.
 *   3. CPU-aware `idleTimer`: extends genuinely busy silent processes (`idleCpuExtensions >= 1`)
 *      while promptly killing genuinely stalled zero-CPU processes (`idleTimedOut: true`).
 *   4. Sliding progress-driven `timeoutMs`: extends active workers up to `maxTimeoutMs`
 *      (`slidingExtensions >= 1`) while enforcing hard ceiling and killing idle ones at initial deadline.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  buildHeadlessCommandSpec,
  extractReadableOutput,
  parsePsCpuSeconds,
  parseStructuredCliEvent,
  probeChildProcessTreeCpu,
  runHeadlessWorker
} from '../worker/runtime/index.mjs'

function createMockSpawn(driverFn) {
  return (_cmd, _args, _opts) => {
    const child = new EventEmitter()
    child.pid = 424242
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { write() {}, end() {} }
    child.killedWith = []
    child.kill = (sig) => {
      child.killedWith.push(sig)
      setTimeout(() => child.emit('close', null), 10)
    }
    queueMicrotask(() => driverFn(child))
    return child
  }
}

test('v10.8 zcode (glm-53) uses --output-format stream-json and parses zcode-stream-json cleanly', () => {
  const spec = buildHeadlessCommandSpec(
    { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    { prompt: 'audit repo', cwd: '/tmp', mode: 'plan', effort: 'medium', model: 'glm-5.3' }
  )
  assert.equal(spec.cmd, 'zcode')
  assert.equal(spec.streamProtocol, 'zcode-stream-json')
  const fmtIdx = spec.args.indexOf('--output-format')
  assert.ok(fmtIdx !== -1 && spec.args[fmtIdx + 1] === 'stream-json')
  assert.ok(spec.args.includes('--disallowed-tools'))

  const initEv = parseStructuredCliEvent(
    JSON.stringify({ type: 'session.created', payload: { model: 'zai/glm-5.3' } }),
    'zcode-stream-json'
  )
  assert.equal(initEv.initModel, 'zai/glm-5.3')

  const toolEv = parseStructuredCliEvent(
    JSON.stringify({ type: 'tool.updated', payload: { toolName: 'Bash', input: { command: 'gh api repos/x/y' } } }),
    'zcode-stream-json'
  )
  assert.match(toolEv.progressLine, /Bash.*gh api/)

  const streamEv = parseStructuredCliEvent(
    JSON.stringify({ type: 'model.streaming', payload: { delta: 'Analyzing repo architecture...' } }),
    'zcode-stream-json'
  )
  assert.match(streamEv.progressLine, /Analyzing repo/)

  const resEv = parseStructuredCliEvent(
    JSON.stringify({ type: 'result', sessionId: 'sess_1', response: '# Final ZCode Report\nAll clear.' }),
    'zcode-stream-json'
  )
  assert.equal(resEv.finalResult, '# Final ZCode Report\nAll clear.')
  assert.equal(resEv.terminalResult, true)

  const errEv = parseStructuredCliEvent(
    JSON.stringify({ type: 'turn.failed', payload: { error: { message: 'upstream 503' } } }),
    'zcode-stream-json'
  )
  assert.match(errEv.errorMessage, /upstream 503/)

  const rawStream = [
    JSON.stringify({ type: 'session.created', payload: { model: 'zai/glm-5.3' } }),
    JSON.stringify({ type: 'model.streaming', payload: { delta: 'working' } }),
    JSON.stringify({ type: 'result', response: 'Verified final answer.' })
  ].join('\n')
  assert.equal(extractReadableOutput(rawStream, 'zcode-stream-json'), 'Verified final answer.')
})

test('v10.8 zcode stream-json fails closed if process exits 0 without terminal result or output', async () => {
  const res = await runHeadlessWorker({
    agent: { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    prompt: 'test',
    cwd: '/tmp',
    timeoutMs: 5000,
    spawnImpl: createMockSpawn((child) => {
      child.stdout.emit('data', JSON.stringify({ type: 'session.created', payload: {} }) + '\n')
      setTimeout(() => child.emit('close', 0), 20)
    })
  })
  assert.equal(res.ok, false)
  assert.match(String(res.error || ''), /without terminal result/i)
})

test('v10.8 parsePsCpuSeconds & probeChildProcessTreeCpu work cleanly on live POSIX process', () => {
  assert.equal(parsePsCpuSeconds('01:23.45'), 83.45)
  assert.equal(parsePsCpuSeconds('02:10:05'), 7805)
  assert.equal(parsePsCpuSeconds('1-02:03:04'), 93784)
  assert.equal(parsePsCpuSeconds(''), 0)

  if (process.platform !== 'win32') {
    const snap = probeChildProcessTreeCpu(process.pid)
    assert.equal(snap.alive, true)
    assert.ok(snap.procCount >= 1)
    assert.ok(snap.totalCpuSec >= 0)
  }
})

test('v10.8 CPU-aware idleTimer extends active non-streaming process and kills truly stalled zero-CPU process', async () => {
  // Case A: silent stdout, but process tree burns real CPU (+2.5s) -> extends & finishes ok
  let probeCalls = 0
  const progressLog = []
  const aliveRes = await runHeadlessWorker({
    agent: { id: 'codex', orcaAgent: 'codex', vendor: 'openai' },
    prompt: 'heavy silent work',
    cwd: '/tmp',
    timeoutMs: 3000,
    idleTimeoutMs: 120,
    watchdogIntervalMs: 50,
    maxIdleCpuExtensions: 4,
    minIdleCpuDeltaSec: 0.5,
    probeProcessTree: () => {
      probeCalls += 1
      return { alive: true, procCount: 2, totalCpuSec: probeCalls * 2.5 }
    },
    onProgress: ({ tail }) => progressLog.push(tail),
    spawnImpl: createMockSpawn((child) => {
      setTimeout(() => {
        child.stdout.emit(
          'data',
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Completed after silent CPU work.' } }) + '\n'
        )
        child.emit('close', 0)
      }, 280)
    })
  })
  assert.equal(aliveRes.ok, true)
  assert.ok(aliveRes.idleCpuExtensions >= 1, `expected >= 1 idle CPU extension, got ${aliveRes.idleCpuExtensions}`)
  assert.ok(progressLog.some((l) => /进程树持续活跃/.test(l)))

  // Case B: silent stdout AND zero CPU delta -> killed cleanly by idleTimer
  const stalledRes = await runHeadlessWorker({
    agent: { id: 'codex', orcaAgent: 'codex', vendor: 'openai' },
    prompt: 'hung network call',
    cwd: '/tmp',
    timeoutMs: 3000,
    idleTimeoutMs: 120,
    watchdogIntervalMs: 50,
    maxIdleCpuExtensions: 4,
    minIdleCpuDeltaSec: 0.5,
    probeProcessTree: () => ({ alive: true, procCount: 1, totalCpuSec: 0.1 }),
    spawnImpl: createMockSpawn(() => {
      // emit nothing, hang forever until killed
    })
  })
  assert.equal(stalledRes.ok, false)
  assert.equal(stalledRes.idleTimedOut, true)
  assert.match(String(stalledRes.error || ''), /无活动超时/)
})

test('v10.8 sliding timeout extends active worker past initial timeoutMs and still enforces hard maxTimeoutMs', async () => {
  // Case A: worker streams heartbeats every 70ms, finishes at 320ms (> initial timeoutMs=180ms, < maxTimeoutMs=800ms)
  const progressLines = []
  const okRes = await runHeadlessWorker({
    agent: { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    prompt: 'long streaming research',
    cwd: '/tmp',
    timeoutMs: 180,
    slidingTimeout: true,
    maxTimeoutMs: 800,
    slidingExtendStepMs: 220,
    slidingActivityWindowMs: 150,
    watchdogIntervalMs: 40,
    onProgress: ({ tail }) => progressLines.push(tail),
    spawnImpl: createMockSpawn((child) => {
      const tick = setInterval(() => {
        child.stdout.emit('data', JSON.stringify({ type: 'model.streaming', payload: { delta: 'still working...' } }) + '\n')
      }, 65)
      setTimeout(() => {
        clearInterval(tick)
        child.stdout.emit('data', JSON.stringify({ type: 'result', response: 'Done after sliding extension!' }) + '\n')
        child.emit('close', 0)
      }, 310)
    })
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.output, 'Done after sliding extension!')
  assert.ok(okRes.slidingExtensions >= 1)
  assert.ok(progressLines.some((l) => /自动顺延上限/.test(l)))

  // Case B: worker keeps streaming forever -> still capped at hard maxTimeoutMs (360ms)
  let capTick
  const cappedRes = await runHeadlessWorker({
    agent: { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    prompt: 'infinite stream',
    cwd: '/tmp',
    timeoutMs: 140,
    slidingTimeout: true,
    maxTimeoutMs: 360,
    slidingExtendStepMs: 120,
    slidingActivityWindowMs: 140,
    watchdogIntervalMs: 35,
    spawnImpl: createMockSpawn((child) => {
      capTick = setInterval(() => {
        child.stdout.emit('data', JSON.stringify({ type: 'model.streaming', payload: { delta: 'tick' } }) + '\n')
      }, 50)
      child.on('close', () => clearInterval(capTick))
    })
  })
  clearInterval(capTick)
  assert.equal(cappedRes.ok, false)
  assert.ok(cappedRes.slidingExtensions >= 1)
  assert.match(String(cappedRes.error || ''), /后台执行超时/)
})
