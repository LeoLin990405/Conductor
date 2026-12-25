import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import {
  buildHeadlessCommandSpec,
  extractBestCliError,
  extractProgressTail,
  loadDeepSeekEnvKey,
  parseStructuredCliEvent,
  resolveWorkerExecutionProfile,
  runHeadlessWorker,
  stripAnsi
} from '../worker/runtime/index.mjs'

function makeMockChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdinData = ''
  child.stdinEnded = false
  child.killedSignals = []
  child.stdin = {
    write(chunk) {
      child.stdinData += String(chunk)
    },
    end() {
      child.stdinEnded = true
    }
  }
  child.kill = (sig) => {
    child.killedSignals.push(sig)
    if (sig === 'SIGTERM') {
      queueMicrotask(() => child.emit('close', null))
    }
  }
  return child
}

test('buildHeadlessCommandSpec maps all 12 CLI agents with full-auto YOLO flags', () => {
  const cwd = os.tmpdir()
  const cases = [
    { agent: { orcaAgent: 'codex' }, cmd: 'codex', mustInclude: ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '-C', cwd, '-'], stdin: true },
    { agent: { orcaAgent: 'claude' }, cmd: 'claude', mustInclude: ['-p', '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose'], stdin: true },
    { agent: { orcaAgent: 'antigravity' }, cmd: 'agy', mustInclude: ['--dangerously-skip-permissions', '--output-format', 'text', '-p=check repo'], stdin: false },
    { agent: { orcaAgent: 'pi', model: 'stepfun/step-3.5' }, cmd: 'pi', mustInclude: ['-p', '--model', 'stepfun/step-3.5', 'check repo'], stdin: false },
    { agent: { orcaAgent: 'omp', model: 'doubao/seed-2.0' }, cmd: 'omp', mustInclude: ['-p', '--model', 'doubao/seed-2.0', 'check repo'], stdin: false },
    { agent: { orcaAgent: 'zcode' }, cmd: 'zcode', mustInclude: ['-p', 'check repo', '--mode', 'yolo', '--cwd', cwd], stdin: false },
    { agent: { orcaAgent: 'dsh' }, cmd: 'dsh', mustInclude: ['headless', '--json', 'check repo'], stdin: false },
    { agent: { orcaAgent: 'grok' }, cmd: 'grok', mustInclude: ['-p', 'check repo', '--always-approve'], stdin: false },
    { agent: { orcaAgent: 'qwen-code' }, cmd: 'qwen', mustInclude: ['-p', 'check repo', '--yolo'], stdin: false },
    { agent: { orcaAgent: 'mimo-code' }, cmd: 'mimo', mustInclude: ['run', '--yolo', '--dir', cwd, 'check repo'], stdin: false },
    { agent: { orcaAgent: 'kimi' }, cmd: 'kimi', mustInclude: ['-p', 'check repo'], stdin: false },
    { agent: { orcaAgent: 'opencode', model: 'local-qwen/qwen4-35b' }, cmd: 'opencode', mustInclude: ['run', '--auto', '--archived', '-m', 'local-qwen/qwen4-35b', 'check repo'], stdin: false }
  ]

  for (const c of cases) {
    const spec = buildHeadlessCommandSpec(c.agent, { prompt: 'check repo', cwd, outputFile: '/tmp/out.txt' })
    assert.ok(spec, `spec should exist for ${c.agent.orcaAgent}`)
    assert.equal(spec.cmd, c.cmd)
    for (const token of c.mustInclude) {
      assert.ok(spec.args.includes(token), `${c.agent.orcaAgent} args should include ${token}: ${JSON.stringify(spec.args)}`)
    }
    if (c.stdin) {
      assert.equal(spec.stdinText, 'check repo')
    } else {
      assert.equal(spec.stdinText, null)
    }
  }

  assert.equal(buildHeadlessCommandSpec({ orcaAgent: 'unknown-cli' }, { prompt: 'hi', cwd }), null)
})

test('stripAnsi and extractProgressTail strip ANSI & OSC title jitter cleanly', () => {
  const dirty = '\x1b]0;ZC | ⠸ thinking...\x07\x1b[32mStep 1 ok\x1b[0m\n──────────\nLine 2 done\n'
  assert.equal(stripAnsi(dirty), 'Step 1 ok\n──────────\nLine 2 done\n')
  assert.equal(extractProgressTail(dirty, 4, 200), 'Step 1 ok\nLine 2 done')
})

test('runHeadlessWorker captures codex -o output file and streams progress', async () => {
  let capturedCmd = ''
  let capturedArgs = []
  let capturedChild = null
  const progressEvents = []

  const p = runHeadlessWorker({
    agent: { id: 'codex', label: 'Codex', orcaAgent: 'codex' },
    prompt: 'summarize repo',
    cwd: os.tmpdir(),
    onProgress: (ev) => progressEvents.push(ev),
    spawnImpl: (cmd, args) => {
      capturedCmd = cmd
      capturedArgs = args
      capturedChild = makeMockChild()
      queueMicrotask(() => {
        capturedChild.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: 't1' })}\n`)
        const outIdx = args.indexOf('-o')
        assert.ok(outIdx >= 0, 'codex should receive -o output file')
        fs.writeFileSync(args[outIdx + 1], 'Final clean report from codex\n', 'utf8')
        capturedChild.emit('close', 0)
      })
      return capturedChild
    }
  })

  const res = await p
  assert.equal(res.ok, true)
  assert.equal(capturedCmd, 'codex')
  assert.equal(capturedChild.stdinData, 'summarize repo')
  assert.equal(capturedChild.stdinEnded, true)
  assert.equal(res.output, 'Final clean report from codex')
  assert.ok(progressEvents.length >= 1)
  assert.ok(progressEvents.every((ev) => !String(ev.tail || '').includes('{"type":')))
  // Temp file must be cleaned up
  const outIdx = capturedArgs.indexOf('-o')
  assert.equal(fs.existsSync(capturedArgs[outIdx + 1]), false)
})

test('runHeadlessWorker reads DSH NDJSON and reports the durable provider/model actually used', async () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-dsh-headless-'))
  const cwd = '/tmp/conductor-dsh-headless'
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    fs.mkdirSync(cwd, { recursive: true })
    const sessionDir = path.join(dshHome, 'sessions', '--tmp-conductor-dsh-headless--', 'session-headless-runtime')
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.writeFileSync(
      path.join(sessionDir, 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({
        type: 'request/context',
        data: { provider: 'deepseek-official', model: 'deepseek-v4-pro', contextWindow: 128000 }
      })}\n`))
    )
    const progress = []
    const res = await runHeadlessWorker({
      agent: { id: 'dsh', label: 'DeepSeek Harness', orcaAgent: 'dsh' },
      prompt: 'check repo',
      cwd,
      onProgress: (event) => progress.push(event),
      spawnImpl: (_cmd, args) => {
        assert.ok(args.includes('--json'))
        assert.ok(!args.includes('--model'))
        const child = makeMockChild()
        queueMicrotask(() => {
          child.stdout.emit('data', `${JSON.stringify({ type: 'session', sessionId: 'session-headless-runtime' })}\n`)
          child.stdout.emit('data', `${JSON.stringify({ type: 'text', text: 'Working through the repository.' })}\n`)
          child.stdout.emit('data', `${JSON.stringify({ type: 'final', text: 'Repository check complete.' })}\n`)
          child.emit('close', 0)
        })
        return child
      }
    })
    assert.equal(res.ok, true)
    assert.equal(res.output, 'Repository check complete.')
    assert.deepEqual(res.runtimeModel, {
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      source: 'dsh-session',
      sessionId: 'session-headless-runtime'
    })
    assert.ok(progress.some((event) => String(event.tail || '').includes('已完成输出，正在整理结果')))
    assert.ok(progress.every((event) => !String(event.tail || '').includes('{"type":')))
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    fs.rmSync(dshHome, { recursive: true, force: true })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test('runHeadlessWorker strips DEEPSEEK_API_KEY for pi and omp', async () => {
  const prevKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'sk-should-not-leak'
  let seenEnv = null
  try {
    const res = await runHeadlessWorker({
      agent: { id: 'pi', label: 'StepFun', orcaAgent: 'pi', model: 'stepfun/step-3.5' },
      prompt: 'hello',
      cwd: os.tmpdir(),
      spawnImpl: (_cmd, _args, opts) => {
        seenEnv = opts.env
        const child = makeMockChild()
        queueMicrotask(() => {
          child.stdout.emit('data', 'pi reply')
          child.emit('close', 0)
        })
        return child
      }
    })
    assert.equal(res.ok, true)
    assert.equal('DEEPSEEK_API_KEY' in seenEnv, false)
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
  }
})

test('runHeadlessWorker supports AbortSignal cancellation cleanly', async () => {
  const ac = new AbortController()
  let childRef = null
  const p = runHeadlessWorker({
    agent: { id: 'claude', label: 'Claude', orcaAgent: 'claude' },
    prompt: 'long task',
    cwd: os.tmpdir(),
    signal: ac.signal,
    spawnImpl: () => {
      childRef = makeMockChild()
      return childRef
    }
  })
  await new Promise((r) => setTimeout(r, 10))
  ac.abort()
  const res = await p
  assert.equal(res.ok, false)
  assert.equal(res.cancelled, true)
  assert.ok(childRef.killedSignals.includes('SIGTERM'))
})

test('runHeadlessWorker handles timeout and cleans up', async () => {
  const res = await runHeadlessWorker({
    agent: { id: 'zcode', label: 'ZCode', orcaAgent: 'zcode' },
    prompt: 'hang forever',
    cwd: os.tmpdir(),
    timeoutMs: 30,
    spawnImpl: () => makeMockChild()
  })
  assert.equal(res.ok, false)
  assert.match(res.error, /超时/)
})

test('parseStructuredCliEvent & runHeadlessWorker extract live tool progress from claude stream-json and codex --json', async () => {
  const c1 = parseStructuredCliEvent(
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'worker/main.mjs' } }] }
    }),
    'claude-stream-json'
  )
  assert.equal(c1.progressLine, '调用 Read: worker/main.mjs')

  const x1 = parseStructuredCliEvent(
    JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }),
    'codex-jsonl'
  )
  assert.equal(x1.progressLine, '执行命令: npm test')

  const progressLines = []
  const res = await runHeadlessWorker({
    agent: { id: 'claude', label: 'Claude', orcaAgent: 'claude' },
    prompt: 'check worker',
    cwd: os.tmpdir(),
    onProgress: (ev) => progressLines.push(ev.tail),
    spawnImpl: () => {
      const child = makeMockChild()
      queueMicrotask(() => {
        child.stdout.emit(
          'data',
          `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'worker/main.mjs' } }] } })}\n`
        )
        child.stdout.emit(
          'data',
          `${JSON.stringify({ type: 'result', result: 'Claude 最终结构化总结' })}\n`
        )
        child.emit('close', 0)
      })
      return child
    }
  })
  assert.equal(res.ok, true)
  assert.equal(res.output, 'Claude 最终结构化总结')
  assert.ok(progressLines.some((l) => l.includes('调用 Read: worker/main.mjs')))
})

test('v4.8 resolveWorkerExecutionProfile & buildHeadlessCommandSpec translate mode/effort/model natively across CLIs', () => {
  const pArch = resolveWorkerExecutionProfile({ agent: { id: 'claude', orcaAgent: 'claude' }, role: 'architect' })
  assert.equal(pArch.mode, 'plan')
  assert.equal(pArch.effort, 'high')
  assert.equal(pArch.model, 'opus')

  const pRes = resolveWorkerExecutionProfile({ agent: { id: 'claude', orcaAgent: 'claude' }, role: 'research' })
  assert.equal(pRes.mode, 'plan')
  assert.equal(pRes.model, null) // follows Claude CLI native default (Opus 5.5+) unless explicit --model or economy preset

  const pSaved = resolveWorkerExecutionProfile({
    agent: { id: 'codex', orcaAgent: 'codex' },
    role: 'implement',
    roleProfile: { mode: 'plan', effort: 'max', tier: 'deep' }
  })
  assert.equal(pSaved.mode, 'plan')
  assert.equal(pSaved.effort, 'max')
  assert.equal(pSaved.model, null) // codex keeps authenticated default unless explicit --model

  const cwd = os.tmpdir()
  const claudePlan = buildHeadlessCommandSpec({ orcaAgent: 'claude' }, { prompt: 'plan it', cwd, mode: 'plan', effort: 'high', model: 'opus', claudeConfigPath: '' })
  assert.ok(claudePlan.args.includes('--permission-mode') && claudePlan.args.includes('plan'))
  assert.ok(claudePlan.args.includes('--effort') && claudePlan.args.includes('high'))
  assert.ok(claudePlan.args.includes('--model') && claudePlan.args.includes('opus'))

  const codexPlan = buildHeadlessCommandSpec({ orcaAgent: 'codex' }, { prompt: 'plan it', cwd, mode: 'plan', effort: 'max', model: 'gpt-6.3-astra' })
  assert.ok(codexPlan.args.includes('-s') && codexPlan.args.includes('read-only'))
  assert.ok(codexPlan.args.includes('model_reasoning_effort="max"'))
  assert.ok(codexPlan.args.includes('-m') && codexPlan.args.includes('gpt-6.3-astra'))

  const grokPlan = buildHeadlessCommandSpec({ orcaAgent: 'grok' }, { prompt: 'scan', cwd, mode: 'plan', effort: 'max' })
  assert.ok(grokPlan.args.includes('--always-approve'))
  assert.ok(grokPlan.args.includes('--disallowed-tools') && grokPlan.args.includes('write,search_replace'))
  assert.ok(grokPlan.args.includes('--no-plan'))
  assert.ok(!grokPlan.args.includes('--permission-mode'))
  assert.match(grokPlan.args[1], /只读规划模式/)
  assert.ok(grokPlan.args.includes('--output-format') && grokPlan.args.includes('stream-json'))
  assert.ok(grokPlan.args.includes('--reasoning-effort') && grokPlan.args.includes('xhigh'))
  assert.equal(grokPlan.streamProtocol, 'claude-stream-json')

  const zcodePlan = buildHeadlessCommandSpec({ orcaAgent: 'zcode' }, { prompt: 'plan', cwd, mode: 'plan', effort: 'high', model: 'zai/glm-5.3', zcodeConfigDir: '' })
  assert.ok(zcodePlan.args.includes('--mode') && zcodePlan.args.includes('yolo'))
  assert.ok(zcodePlan.args.includes('--disallowed-tools') && zcodePlan.args.includes('Edit') && zcodePlan.args.includes('Write'))
  assert.ok(!zcodePlan.args.includes('plan') || zcodePlan.args.indexOf('plan') === 1) // prompt only, never `--mode plan`
  assert.ok(zcodePlan.args.includes('--effort') && zcodePlan.args.includes('high'))
  assert.ok(zcodePlan.args.includes('--model') && zcodePlan.args.includes('zai/glm-5.3'))

  const kimiPlan = buildHeadlessCommandSpec({ orcaAgent: 'kimi' }, { prompt: 'plan', cwd, mode: 'plan', model: 'k3.1' })
  assert.ok(!kimiPlan.args.includes('--auto') && !kimiPlan.args.includes('--plan'))
  assert.ok(kimiPlan.args.includes('-m') && kimiPlan.args.includes('k3.1'))
  assert.match(kimiPlan.args[1], /只读规划模式/)

  const mimoPlan = buildHeadlessCommandSpec({ orcaAgent: 'mimo-code' }, { prompt: 'plan', cwd, mode: 'plan', effort: 'high' })
  assert.equal(mimoPlan.args[0], 'run')
  assert.ok(mimoPlan.args.includes('--yolo'))
  assert.ok(mimoPlan.args.includes('--variant') && mimoPlan.args.includes('high'))
  assert.ok(!mimoPlan.args.includes('-p'))

  // Grok init + thinking stream-json event parsing & Claude hook_started noise suppression
  const gInit = parseStructuredCliEvent(
    JSON.stringify({ type: 'system', subtype: 'init', model: 'grok-4.7-build-fast' }),
    'claude-stream-json'
  )
  assert.equal(gInit.initModel, 'grok-4.7-build-fast')
  assert.equal(gInit.progressLine, '模型已就绪: grok-4.7-build-fast')

  const cHook = parseStructuredCliEvent(
    JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }),
    'claude-stream-json'
  )
  assert.equal(cHook.ignored, true)
  assert.equal(extractProgressTail('{"type":"system","subtype":"hook_started"}\n正常输出\n'), '正常输出')
})

test('v7.6 pi ephemeral --no-session, dsh env credential/permission mode, stdio ignore, and kimi hint', async () => {
  const cwd = os.tmpdir()
  const piPlan = buildHeadlessCommandSpec(
    { orcaAgent: 'pi', model: 'stepfun/step-5' },
    { prompt: 'audit', cwd, mode: 'plan', effort: 'low' }
  )
  assert.ok(piPlan.args.includes('--no-session'))
  assert.ok(piPlan.args.includes('--exclude-tools') && piPlan.args.includes('edit,write'))

  const dshPlan = buildHeadlessCommandSpec({ orcaAgent: 'dsh' }, { prompt: 'plan it', cwd, mode: 'plan' })
  assert.equal(dshPlan.envPatch?.DSH_PERMISSION_MODE, 'read-only')
  const dshBuild = buildHeadlessCommandSpec({ orcaAgent: 'dsh' }, { prompt: 'fix it', cwd, mode: 'build' })
  assert.equal(dshBuild.envPatch?.DSH_PERMISSION_MODE, 'danger-full-access')

  // Test loadDeepSeekEnvKey + dsh env injection (isolated via temp file, never mutating user files)
  const tmpEnv = path.join(os.tmpdir(), `test-deepseek-env-${process.pid}-${Date.now()}`)
  fs.writeFileSync(tmpEnv, '# comment\nexport DEEPSEEK_API_KEY="sk-unit-test-123"\n', 'utf8')
  const prevEnvFile = process.env.DEEPSEEK_ENV_FILE
  const prevKey = process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_ENV_FILE = tmpEnv
  let seenDshOpts = null
  try {
    assert.equal(loadDeepSeekEnvKey(tmpEnv), 'sk-unit-test-123')
    const res = await runHeadlessWorker({
      agent: { id: 'dsh', label: 'DeepSeek', orcaAgent: 'dsh' },
      prompt: 'hi',
      cwd,
      mode: 'plan',
      spawnImpl: (_cmd, _args, opts) => {
        seenDshOpts = opts
        const child = makeMockChild()
        queueMicrotask(() => {
          child.stdout.emit('data', 'PONG\n')
          child.emit('close', 0)
        })
        return child
      }
    })
    assert.equal(res.ok, true)
    assert.equal(seenDshOpts.env.DEEPSEEK_API_KEY, 'sk-unit-test-123')
    assert.equal(seenDshOpts.env.DSH_PERMISSION_MODE, 'read-only')
    assert.deepEqual(seenDshOpts.stdio, ['ignore', 'pipe', 'pipe'])
  } finally {
    try {
      fs.unlinkSync(tmpEnv)
    } catch {
      // ignore
    }
    if (prevEnvFile === undefined) delete process.env.DEEPSEEK_ENV_FILE
    else process.env.DEEPSEEK_ENV_FILE = prevEnvFile
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
  }

  // Kimi opaque failure gets actionable OAuth quota / 429 hint
  const kimiErr = extractBestCliError(
    'kimi version 2.10.1\nerror: failed to run prompt: Prompt turn ended with reason: failed\nSee log: /tmp/x.log',
    ''
  )
  assert.match(kimiErr, /Prompt turn ended with reason: failed/)
  assert.match(kimiErr, /OAuth 月度配额耗尽或上游 429/)
})
