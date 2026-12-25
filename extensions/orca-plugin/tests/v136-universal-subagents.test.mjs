/**
 * tests/v136-universal-subagents.test.mjs
 *
 * Verifies Conductor v13.6.0 Universal Subagent Fan-Out across ALL headless CLI agents
 * + StepFun (`pi`) managed subagent extension (`pi-subagent-ext.mjs`).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  PI_SUBAGENT_EXT_PATH,
  VENDOR_CAPABILITY_PROFILES,
  buildHeadlessCommandSpec,
  buildSubagentChildArgs,
  createConcurrencySemaphore,
  getSubagentToolHint,
  mapWithConcurrencyLimit,
  parseStructuredCliEvent,
  resolveSafeSubagentCwd,
  resolveSubagentConfig,
  runPiSubagentTask
} from '../worker/runtime/index.mjs'
import conductorPiSubagentExtension from '../worker/runtime/pi-subagent-ext.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '..', 'bin', 'sa-worker')

function makeMockChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 99999
  child.killedSignals = []
  child.kill = (sig) => {
    child.killedSignals.push(sig)
    queueMicrotask(() => child.emit('close', 143))
  }
  return child
}

test('v13.6: all headless CLI capability profiles enable subagents while non-headless entries remain false', () => {
  const expectedHeadless = [
    'claude',
    'codex',
    'glm-53',
    'minimax-m3',
    'doubao-21',
    'qwen-code',
    'step-5',
    'dsh',
    'local-qwen',
    'grok',
    'kimi-k31',
    'mimo-code',
    'antigravity'
  ]
  for (const id of expectedHeadless) {
    const prof = VENDOR_CAPABILITY_PROFILES[id]
    assert.ok(prof, `missing capability profile for ${id}`)
    assert.equal(prof.supportsHeadless, true, `${id}.supportsHeadless`)
    assert.equal(prof.supportsSubagents, true, `${id}.supportsSubagents must be true`)
    assert.ok(prof.maxParallelSubagents >= 2, `${id}.maxParallelSubagents >= 2`)
    assert.ok(getSubagentToolHint(prof.orcaAgent).includes('[Subagent Tool Hint:'), `tool hint for ${id}`)
  }

  for (const nonHeadless of ['cursor', 'manus-research']) {
    const prof = VENDOR_CAPABILITY_PROFILES[nonHeadless]
    assert.equal(prof.supportsHeadless, false)
    assert.equal(prof.supportsSubagents, false)
    assert.equal(prof.maxParallelSubagents, 0)
  }
})

test('v13.6: buildHeadlessCommandSpec wires -e pi-subagent-ext.mjs for pi and --max-subagent-depth 1 for qwen', () => {
  const cwd = os.tmpdir()
  assert.equal(fs.existsSync(PI_SUBAGENT_EXT_PATH), true, 'PI_SUBAGENT_EXT_PATH must exist on disk')

  // 1. pi with maxSubagents=3 loads managed extension + sets envPatch
  const piSub = buildHeadlessCommandSpec(
    { orcaAgent: 'pi', model: 'stepfun/step-5' },
    { prompt: 'audit repo', cwd, mode: 'plan', effort: 'high', maxSubagents: 3, env: {} }
  )
  const extIdx = piSub.args.indexOf('-e')
  assert.ok(extIdx >= 0, 'pi must receive -e flag when maxSubagents > 0')
  assert.equal(piSub.args[extIdx + 1], PI_SUBAGENT_EXT_PATH)
  assert.equal(piSub.envPatch?.SA_MAX_SUBAGENTS, '3')
  assert.equal(piSub.envPatch?.SA_SUBAGENT_MODE, 'plan')
  assert.equal(piSub.envPatch?.SA_SUBAGENT_DEPTH, '0')
  assert.equal(piSub.envPatch?.SA_SUBAGENT_MODEL, 'stepfun/step-5')

  // 2. pi with maxSubagents=0 or nested depth=1 omits -e
  const piZero = buildHeadlessCommandSpec(
    { orcaAgent: 'pi', model: 'stepfun/step-5' },
    { prompt: 'simple task', cwd, mode: 'build', maxSubagents: 0, env: {} }
  )
  assert.equal(piZero.args.includes('-e'), false, 'pi must omit -e when maxSubagents=0')

  const piNested = buildHeadlessCommandSpec(
    { orcaAgent: 'pi', model: 'stepfun/step-5' },
    { prompt: 'nested task', cwd, mode: 'build', maxSubagents: 3, env: { SA_SUBAGENT_DEPTH: '1' } }
  )
  assert.equal(piNested.args.includes('-e'), false, 'pi must omit -e when SA_SUBAGENT_DEPTH >= 1')

  // 3. qwen-code with maxSubagents=3 bounds nesting via --max-subagent-depth 1
  const qwenSub = buildHeadlessCommandSpec(
    { orcaAgent: 'qwen-code' },
    { prompt: 'audit repo', cwd, mode: 'plan', maxSubagents: 3, env: {} }
  )
  const depthIdx = qwenSub.args.indexOf('--max-subagent-depth')
  assert.ok(depthIdx >= 0)
  assert.equal(qwenSub.args[depthIdx + 1], '1')
  assert.equal(qwenSub.envPatch?.SA_MAX_SUBAGENTS, '3')

  const qwenZero = buildHeadlessCommandSpec(
    { orcaAgent: 'qwen-code' },
    { prompt: 'audit repo', cwd, mode: 'plan', maxSubagents: 0, env: {} }
  )
  assert.equal(qwenZero.args.includes('--max-subagent-depth'), false)
})

test('v13.6: pi-subagent-ext enforces anti-nesting, plan read-only inheritance, cwd containment, concurrency & abort', async () => {
  // 1. Config depth & budget guards
  assert.equal(resolveSubagentConfig({ SA_SUBAGENT_DEPTH: '1', SA_MAX_SUBAGENTS: '3' }).enabled, false)
  assert.equal(resolveSubagentConfig({ SA_SUBAGENT_DEPTH: '0', SA_MAX_SUBAGENTS: '0' }).enabled, false)
  const cfg = resolveSubagentConfig({ SA_SUBAGENT_DEPTH: '0', SA_MAX_SUBAGENTS: '3', SA_SUBAGENT_MODE: 'plan' })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.maxConcurrency, 3)
  assert.equal(cfg.parentMode, 'plan')

  // 2. Plan mode forces read-only even when role is `worker`, and always sets --no-extensions
  const workerUnderPlan = buildSubagentChildArgs({
    role: 'worker',
    task: 'inspect files',
    parentMode: 'plan',
    model: 'stepfun/step-5',
    thinkingLevel: 'high'
  })
  assert.equal(workerUnderPlan.readOnly, true)
  assert.ok(workerUnderPlan.args.includes('--no-extensions'))
  assert.ok(workerUnderPlan.args.includes('--no-session'))
  assert.ok(workerUnderPlan.args.includes('--exclude-tools'))
  assert.ok(workerUnderPlan.args.includes('edit,write'))
  assert.ok(workerUnderPlan.args.includes('--model') && workerUnderPlan.args.includes('stepfun/step-5'))

  const workerUnderBuild = buildSubagentChildArgs({
    role: 'worker',
    task: 'edit module',
    parentMode: 'build',
    model: 'stepfun/step-5',
    thinkingLevel: 'high'
  })
  assert.equal(workerUnderBuild.readOnly, false)
  assert.equal(workerUnderBuild.args.includes('--exclude-tools'), false)

  const scoutUnderBuild = buildSubagentChildArgs({
    role: 'scout',
    task: 'find symbols',
    parentMode: 'build',
    thinkingLevel: 'max'
  })
  assert.equal(scoutUnderBuild.readOnly, true)
  assert.ok(scoutUnderBuild.args.includes('edit,write'))
  assert.equal(scoutUnderBuild.args[scoutUnderBuild.args.indexOf('--thinking') + 1], 'medium')

  // 3. CWD containment rejects traversal outside workspace
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sub-cwd-'))
  const subDir = path.join(tmpDir, 'pkg')
  fs.mkdirSync(subDir, { recursive: true })
  try {
    assert.equal(resolveSafeSubagentCwd(tmpDir, 'pkg').ok, true)
    assert.equal(resolveSafeSubagentCwd(tmpDir, '../').ok, false)
    assert.equal(resolveSafeSubagentCwd(tmpDir, '/etc').ok, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 4. Concurrency limiter never exceeds cap
  let active = 0
  let peak = 0
  const mapped = await mapWithConcurrencyLimit([1, 2, 3, 4, 5], 2, async (x) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 15))
    active -= 1
    return x * 10
  })
  assert.deepEqual(mapped, [10, 20, 30, 40, 50])
  assert.equal(peak, 2)

  // 4b. Extension-wide semaphore bounds overlapping single-mode subagent tool calls too
  const sem = createConcurrencySemaphore(2)
  let semActive = 0
  let semPeak = 0
  await Promise.all(
    [1, 2, 3, 4, 5].map(() =>
      sem.run(async () => {
        semActive += 1
        semPeak = Math.max(semPeak, semActive)
        await new Promise((r) => setTimeout(r, 12))
        semActive -= 1
      })
    )
  )
  assert.equal(semPeak, 2)

  // 5. runPiSubagentTask spawns with SA_SUBAGENT_DEPTH=1, strips DEEPSEEK_API_KEY, and parses JSONL output
  let capturedSpawn = null
  const progressNotes = []
  const runRes = await runPiSubagentTask({
    role: 'scout',
    task: 'check index',
    cwd: os.tmpdir(),
    parentMode: 'build',
    model: 'stepfun/step-5',
    env: { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'should-not-leak' },
    onProgress: (note) => progressNotes.push(note),
    spawnImpl: (bin, args, opts) => {
      capturedSpawn = { bin, args, opts }
      const child = makeMockChild()
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'tool_execution_start', toolName: 'read', args: { path: 'a.mjs' } })}\n`)
        child.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', content: [{ type: 'text', text: 'Found 3 symbols in a.mjs' }] }
          })}\n`
        )
        child.emit('close', 0)
      })
      return child
    }
  })
  assert.equal(runRes.ok, true)
  assert.equal(runRes.output, 'Found 3 symbols in a.mjs')
  assert.equal(capturedSpawn.opts.env.SA_SUBAGENT_DEPTH, '1')
  assert.equal(capturedSpawn.opts.env.SA_MAX_SUBAGENTS, '0')
  assert.equal(capturedSpawn.opts.env.DEEPSEEK_API_KEY, undefined)
  assert.ok(progressNotes.some((n) => n.includes('read: a.mjs')))

  // 6. AbortSignal terminates child cleanly
  const ac = new AbortController()
  const abortPromise = runPiSubagentTask({
    role: 'scout',
    task: 'long wait',
    cwd: os.tmpdir(),
    signal: ac.signal,
    spawnImpl: () => {
      const child = makeMockChild()
      setTimeout(() => ac.abort(), 10)
      return child
    }
  })
  const abortRes = await abortPromise
  assert.equal(abortRes.ok, false)
  assert.equal(abortRes.status, 'aborted')

  // 7. Extension registration respects depth guard
  const registered = []
  const fakePi = {
    on: () => {},
    registerTool: (t) => registered.push(t)
  }
  const prevDepth = process.env.SA_SUBAGENT_DEPTH
  const prevMax = process.env.SA_MAX_SUBAGENTS
  try {
    process.env.SA_SUBAGENT_DEPTH = '1'
    process.env.SA_MAX_SUBAGENTS = '3'
    conductorPiSubagentExtension(fakePi)
    assert.equal(registered.length, 0, 'must NOT register tool when SA_SUBAGENT_DEPTH=1')

    process.env.SA_SUBAGENT_DEPTH = '0'
    process.env.SA_MAX_SUBAGENTS = '3'
    conductorPiSubagentExtension(fakePi)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, 'subagent')
  } finally {
    if (prevDepth === undefined) delete process.env.SA_SUBAGENT_DEPTH
    else process.env.SA_SUBAGENT_DEPTH = prevDepth
    if (prevMax === undefined) delete process.env.SA_MAX_SUBAGENTS
    else process.env.SA_MAX_SUBAGENTS = prevMax
  }
})

test('v13.6: pi-jsonl parser surfaces subagent & omp task tool progress cleanly and sa-worker --dry-run wires StepFun subagents', async () => {
  const startParallel = parseStructuredCliEvent(
    JSON.stringify({
      type: 'tool_execution_start',
      toolName: 'subagent',
      args: { tasks: [{ role: 'scout', task: 'a' }, { role: 'reviewer', task: 'b' }] }
    }),
    'pi-jsonl'
  )
  assert.match(startParallel.progressLine, /派生子代理: 2 个并行任务 \(scout\/reviewer\)/)

  const updateParallel = parseStructuredCliEvent(
    JSON.stringify({
      type: 'tool_execution_update',
      toolName: 'subagent',
      partialResult: { content: [{ type: 'text', text: 'Parallel: 1/2 done, 1 running' }] }
    }),
    'pi-jsonl'
  )
  assert.match(updateParallel.progressLine, /子代理进度: Parallel: 1\/2 done, 1 running/)

  const ompTask = parseStructuredCliEvent(
    JSON.stringify({
      type: 'tool_execution_start',
      toolName: 'task',
      args: { subagent_type: 'explore', description: 'inspect router' }
    }),
    'pi-jsonl'
  )
  assert.match(ompTask.progressLine, /派生子代理 \[explore\]: inspect router/)

  // sa-worker --dry-run --agent step-5 emits piSubagentExt & subagent tool hint
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v136-step5-'))
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  try {
    fs.writeFileSync(
      rosterFile,
      JSON.stringify([
        {
          id: 'step-5',
          label: '阶跃 Step-5 (Pi)',
          vendor: 'stepfun',
          kind: 'native',
          orcaAgent: 'pi',
          model: 'stepfun/step-5',
          available: true,
          depleted: false,
          remainingPct: 95,
          roles: ['research', 'implement', 'review'],
          score: 95
        }
      ]),
      'utf8'
    )
    fs.writeFileSync(policyFile, JSON.stringify({ disabledVendors: [], quotaHardStopPct: 95 }), 'utf8')
    const dryRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'step-5',
        '--role', 'research',
        '--effort', 'high',
        '--subagents', '3',
        '--cwd', tmpDir,
        'audit codebase in parallel'
      ],
      {
        env: {
          ...process.env,
          SA_ROSTER_JSON: rosterFile,
          SA_ROUTING_POLICY: policyFile
        },
        cwd: tmpDir
      }
    )
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.agent, 'step-5')
    assert.equal(dryJson.subagentBudget.maxSubagents, 3)
    assert.equal(dryJson.piSubagentExt, PI_SUBAGENT_EXT_PATH)
    assert.match(dryJson.prompt, /\[Subagent Tool Hint: Use the registered `subagent` tool/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
