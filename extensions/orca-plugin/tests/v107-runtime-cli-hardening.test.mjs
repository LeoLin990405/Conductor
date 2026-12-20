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
  buildHeadlessCommandSpec,
  extractBestCliError,
  extractReadableOutput,
  isAgentExcluded,
  isAgentInVendorCooldown,
  isQuotaExhaustionError,
  normalizeExcludeVendorTokens,
  parseStructuredCliEvent,
  readActiveVendorCooldowns,
  recordVendorCooldown,
  runHeadlessWorker
} from '../worker/runtime/index.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '..', 'bin', 'sa-worker')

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

function writeExecutable(filePath, scriptBody) {
  fs.writeFileSync(filePath, scriptBody, { encoding: 'utf8', mode: 0o755 })
  fs.chmodSync(filePath, 0o755)
}

// ============================================================================
// P0-1: minimax-m3 / mcode exec model prefix normalization
// ============================================================================

test('P0-1: buildHeadlessCommandSpec normalizes bare MiniMax model names for mcode exec without affecting other CLIs', () => {
  const cwd = os.tmpdir()

  const bareM4 = buildHeadlessCommandSpec(
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { prompt: 'audit repo', cwd, mode: 'plan', model: 'MiniMax-M4' }
  )
  assert.equal(bareM4.cmd, 'mcode')
  assert.equal(bareM4.args[0], 'exec')
  assert.equal(bareM4.args[bareM4.args.indexOf('--model') + 1], 'minimax/MiniMax-M4')

  const bareVariant = buildHeadlessCommandSpec(
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { prompt: 'audit repo', cwd, mode: 'build', model: 'MiniMax-M4#high' }
  )
  assert.equal(bareVariant.args[bareVariant.args.indexOf('--model') + 1], 'minimax/MiniMax-M4#high')

  const prefixed = buildHeadlessCommandSpec(
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { prompt: 'audit repo', cwd, mode: 'build', model: 'minimax/MiniMax-M3#fast' }
  )
  assert.equal(prefixed.args[prefixed.args.indexOf('--model') + 1], 'minimax/MiniMax-M3#fast')

  const noModel = buildHeadlessCommandSpec(
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { prompt: 'audit repo', cwd, mode: 'plan' }
  )
  assert.equal(noModel.args.includes('--model'), false)

  // Regression guard: claude and antigravity models must NOT receive minimax/ prefix
  const claudeSpec = buildHeadlessCommandSpec(
    { id: 'claude', orcaAgent: 'claude' },
    { prompt: 'audit', cwd, mode: 'plan', model: 'sonnet' }
  )
  assert.equal(claudeSpec.args[claudeSpec.args.indexOf('--model') + 1], 'sonnet')

  const agySpec = buildHeadlessCommandSpec(
    { id: 'antigravity', orcaAgent: 'antigravity' },
    { prompt: 'audit', cwd, mode: 'plan', model: 'gemini-3-pro' }
  )
  assert.equal(agySpec.args[agySpec.args.indexOf('--model') + 1], 'gemini-3-pro')
})

// ============================================================================
// P0-2: Exclusion normalization, quota exhaustion detection, cooldown store & sa-worker E2E
// ============================================================================

test('P0-2: normalizeExcludeVendorTokens splits comma/semicolon lists and expands vendor/agent aliases', () => {
  const set = normalizeExcludeVendorTokens(['bytedance,xai,stepfun', 'Cursor; minimax-m3'])
  assert.equal(isAgentExcluded({ id: 'grok', vendor: 'xai', orcaAgent: 'grok' }, set), true)
  assert.equal(isAgentExcluded({ id: 'doubao-21', vendor: 'bytedance', orcaAgent: 'omp' }, set), true)
  assert.equal(isAgentExcluded({ id: 'step-5', vendor: 'stepfun', orcaAgent: 'pi' }, set), true)
  assert.equal(isAgentExcluded({ id: 'cursor', vendor: 'cursor', orcaAgent: 'cursor' }, set), true)
  assert.equal(isAgentExcluded({ id: 'minimax-m3', vendor: 'minimax', orcaAgent: 'minimax-code' }, set), true)
  assert.equal(isAgentExcluded({ id: 'claude', vendor: 'anthropic', orcaAgent: 'claude' }, set), false)

  // Alias-only exclusion (e.g. passing `--exclude-vendor grok` must exclude vendor `xai`)
  const grokAliasSet = normalizeExcludeVendorTokens('grok')
  assert.equal(isAgentExcluded({ id: 'grok', vendor: 'xai', orcaAgent: 'grok' }, grokAliasSet), true)
})

test('P0-2: isQuotaExhaustionError matches Grok curly-apostrophe usage limit and standard quota/rate-limit errors', () => {
  assert.equal(isQuotaExhaustionError('Error: You’ve reached your free Grok Build usage limit for now.'), true)
  assert.equal(isQuotaExhaustionError("Error: You've reached your free Grok Build usage limit for now."), true)
  assert.equal(isQuotaExhaustionError('quota exceeded for provider xai'), true)
  assert.equal(isQuotaExhaustionError('HTTP 429 Too Many Requests: rate limit exceeded'), true)
  assert.equal(isQuotaExhaustionError('额度已耗尽，请切换模型'), true)
  assert.equal(isQuotaExhaustionError('SyntaxError: Unexpected token } in src/app.js'), false)
  assert.equal(isQuotaExhaustionError(''), false)
})

test('P0-2: vendor cooldown store persists atomically, merges concurrent vendors, and respects TTL expiry', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v107-cooldown-'))
  try {
    const cooldownPath = path.join(tmpDir, 'vendor-cooldowns.json')
    const t0 = 1_700_000_000_000

    recordVendorCooldown({
      vendor: 'xai',
      agentId: 'grok',
      reason: 'Error: You’ve reached your free Grok Build usage limit for now.',
      ttlMs: 60_000,
      cooldownPath,
      nowMs: t0
    })
    recordVendorCooldown({
      vendor: 'minimax',
      agentId: 'minimax-m3',
      reason: 'quota exceeded',
      ttlMs: 120_000,
      cooldownPath,
      nowMs: t0 + 1000
    })

    const activeAtT0 = readActiveVendorCooldowns({ cooldownPath, nowMs: t0 + 5000 })
    assert.equal(isAgentInVendorCooldown({ id: 'grok', vendor: 'xai', orcaAgent: 'grok' }, activeAtT0), true)
    assert.equal(isAgentInVendorCooldown({ id: 'minimax-m3', vendor: 'minimax', orcaAgent: 'minimax-code' }, activeAtT0), true)
    assert.equal(isAgentInVendorCooldown({ id: 'claude', vendor: 'anthropic', orcaAgent: 'claude' }, activeAtT0), false)

    // After xai TTL expires, minimax remains active while xai clears
    const activeAfterXai = readActiveVendorCooldowns({ cooldownPath, nowMs: t0 + 70_000 })
    assert.equal(isAgentInVendorCooldown({ id: 'grok', vendor: 'xai', orcaAgent: 'grok' }, activeAfterXai), false)
    assert.equal(isAgentInVendorCooldown({ id: 'minimax-m3', vendor: 'minimax', orcaAgent: 'minimax-code' }, activeAfterXai), true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P0-2 E2E: sa-worker enforces comma-separated --exclude-vendor, disabledVendors, and cross-process quota cooldowns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v107-saworker-e2e-'))
  const fakeHome = path.join(tmpDir, 'home')
  const fakeBin = path.join(tmpDir, 'bin')
  const invLog = path.join(tmpDir, 'invocations.log')
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'routing-policy.json')
  const cooldownFile = path.join(tmpDir, 'vendor-cooldowns.json')

  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(fakeBin, { recursive: true })

    // Stub CLIs:
    // - grok: fails with Grok curly-apostrophe usage limit
    // - pi (step-5): fails with generic error
    // - mcode (minimax-m3): logs args and fails with generic error
    // - zcode (glm-53): succeeds cleanly
    // - omp (doubao-21): should never be called when excluded
    writeExecutable(
      path.join(fakeBin, 'grok'),
      `#!/bin/sh\necho "grok:$*" >> "${invLog}"\necho "Error: You’ve reached your free Grok Build usage limit for now." >&2\nexit 1\n`
    )
    writeExecutable(
      path.join(fakeBin, 'pi'),
      `#!/bin/sh\necho "pi:$*" >> "${invLog}"\necho "pi transient error" >&2\nexit 1\n`
    )
    writeExecutable(
      path.join(fakeBin, 'mcode'),
      `#!/bin/sh\necho "mcode:$*" >> "${invLog}"\necho "mcode error" >&2\nexit 1\n`
    )
    writeExecutable(
      path.join(fakeBin, 'omp'),
      `#!/bin/sh\necho "omp:$*" >> "${invLog}"\necho "omp should not run" >&2\nexit 1\n`
    )
    writeExecutable(
      path.join(fakeBin, 'zcode'),
      `#!/bin/sh\necho "zcode:$*" >> "${invLog}"\necho "ZCODE_SUCCESS_OK"\nexit 0\n`
    )

    const roster = [
      { id: 'grok', label: 'Grok', vendor: 'xai', kind: 'native', orcaAgent: 'grok', model: null, available: true, depleted: false, remainingPct: 99, roles: ['research'], score: 105 },
      { id: 'step-5', label: 'Step-5', vendor: 'stepfun', kind: 'native', orcaAgent: 'pi', model: 'stepfun/step-5', available: true, depleted: false, remainingPct: 95, roles: ['research'], score: 101 },
      { id: 'doubao-21', label: 'Doubao', vendor: 'bytedance', kind: 'native', orcaAgent: 'omp', model: 'doubao/doubao-seed-evolving', available: true, depleted: false, remainingPct: 92, roles: ['research'], score: 98 },
      { id: 'minimax-m3', label: 'MiniMax', vendor: 'minimax', kind: 'native', orcaAgent: 'minimax-code', model: null, available: true, depleted: false, remainingPct: 88, roles: ['research'], score: 94 },
      { id: 'glm-53', label: 'GLM', vendor: 'zhipu', kind: 'native', orcaAgent: 'zcode', model: null, available: true, depleted: false, remainingPct: 80, roles: ['research'], score: 86 }
    ]
    fs.writeFileSync(rosterFile, JSON.stringify(roster, null, 2), 'utf8')
    fs.writeFileSync(
      policyFile,
      JSON.stringify({
        quotaHardStopPct: 95,
        disabledVendors: [],
        rolePreferences: { research: ['grok', 'step-5', 'doubao-21', 'minimax-m3', 'glm-53'] }
      }, null, 2),
      'utf8'
    )

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      SA_ROSTER_JSON: rosterFile,
      SA_ROUTING_POLICY: policyFile,
      SA_VENDOR_COOLDOWN_PATH: cooldownFile,
      SA_QUOTA_COOLDOWN_MS: '600000'
    }

    // Case 1: Comma-separated --exclude-vendor 'bytedance,xai,stepfun' must skip grok/step-5/doubao-21 on primary AND failover!
    const run1 = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--agent', 'minimax-m3', '--role', 'research', '--mode', 'plan', '--exclude-vendor', 'bytedance,xai,stepfun', 'check docs'],
      { env: baseEnv, cwd: tmpDir }
    )
    assert.match(run1.stdout, /ZCODE_SUCCESS_OK/)
    const log1 = fs.readFileSync(invLog, 'utf8')
    assert.match(log1, /^mcode:/m)
    assert.match(log1, /^zcode:/m)
    assert.doesNotMatch(log1, /^grok:/m, 'excluded xai/grok must NEVER be invoked on failover')
    assert.doesNotMatch(log1, /^pi:/m, 'excluded stepfun/step-5 must NEVER be invoked on failover')
    assert.doesNotMatch(log1, /^omp:/m, 'excluded bytedance/doubao must NEVER be invoked on failover')

    // Case 2: Grok hits curly-apostrophe usage limit -> immediately persisted to cooldown file -> next sa-worker skips grok completely
    fs.writeFileSync(invLog, '', 'utf8')
    const run2 = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--agent', 'grok', '--role', 'research', '--exclude-vendor', 'stepfun,bytedance,minimax', 'check quota'],
      { env: baseEnv, cwd: tmpDir }
    )
    assert.match(run2.stdout, /ZCODE_SUCCESS_OK/)
    assert.match(run2.stderr, /\[sa-worker\] cooldown: grok \(vendor=xai\) marked depleted/)
    assert.equal(fs.existsSync(cooldownFile), true)
    const cooldownData = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'))
    assert.ok(cooldownData.vendors.xai, 'xai must be recorded in shared cooldown file')

    // Subsequent sa-worker with --agent auto (and no --exclude-vendor xai) MUST NOT invoke grok again!
    fs.writeFileSync(invLog, '', 'utf8')
    const run3 = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--agent', 'auto', '--role', 'research', '--exclude-vendor', 'stepfun,bytedance,minimax', 'second concurrent run'],
      { env: baseEnv, cwd: tmpDir }
    )
    assert.match(run3.stdout, /ZCODE_SUCCESS_OK/)
    const log3 = fs.readFileSync(invLog, 'utf8')
    assert.doesNotMatch(log3, /^grok:/m, 'concurrent/subsequent sa-worker must immediately skip cooled-down grok')
    assert.match(log3, /^zcode:/m)

    // Case 3: Persisted disabledVendors in routing-policy.json rejects even explicit --agent and drops foreign --model
    fs.unlinkSync(cooldownFile)
    fs.writeFileSync(invLog, '', 'utf8')
    fs.writeFileSync(
      policyFile,
      JSON.stringify({
        quotaHardStopPct: 95,
        disabledVendors: ['xai', 'stepfun', 'bytedance', 'minimax'],
        rolePreferences: { research: ['grok', 'step-5', 'glm-53'] }
      }, null, 2),
      'utf8'
    )
    const run4 = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--agent', 'grok', '--model', 'grok-4.7', '--role', 'research', 'check disabled policy'],
      { env: baseEnv, cwd: tmpDir }
    )
    assert.match(run4.stdout, /ZCODE_SUCCESS_OK/)
    assert.match(run4.stderr, /disabledVendors/)
    const log4 = fs.readFileSync(invLog, 'utf8')
    assert.doesNotMatch(log4, /^grok:/m, 'disabled xai must never run even when explicitly passed as --agent grok')
    assert.doesNotMatch(log4, /grok-4\.7/, 'rerouted worker must drop foreign --model grok-4.7')
    assert.match(log4, /^zcode:/m)

    // Case 4: SA_DISABLED_VENDORS env var blocks vendor even when policy.disabledVendors is empty
    fs.writeFileSync(invLog, '', 'utf8')
    fs.writeFileSync(
      policyFile,
      JSON.stringify({
        quotaHardStopPct: 95,
        disabledVendors: [],
        rolePreferences: { research: ['grok', 'step-5', 'glm-53'] }
      }, null, 2),
      'utf8'
    )
    const run5 = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--agent', 'grok', '--role', 'research', 'check SA_DISABLED_VENDORS env'],
      { env: { ...baseEnv, SA_DISABLED_VENDORS: 'xai,stepfun,bytedance,minimax' }, cwd: tmpDir }
    )
    assert.match(run5.stdout, /ZCODE_SUCCESS_OK/)
    const log5 = fs.readFileSync(invLog, 'utf8')
    assert.doesNotMatch(log5, /^grok:/m, 'SA_DISABLED_VENDORS must block grok/xai')
    assert.match(log5, /^zcode:/m)

    // Case 5: When ALL vendors are excluded/disabled, sa-worker fails closed with exit 1 instead of running a forbidden vendor
    fs.writeFileSync(invLog, '', 'utf8')
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [SA_WORKER_BIN, '--agent', 'auto', '--role', 'research', '--exclude-vendor', 'zhipu', 'all excluded'],
        { env: { ...baseEnv, SA_DISABLED_VENDORS: 'xai,stepfun,bytedance,minimax' }, cwd: tmpDir }
      ),
      (err) => err.code === 1 && /no available eligible worker/i.test(String(err.stderr || ''))
    )
    assert.equal(fs.readFileSync(invLog, 'utf8').trim(), '', 'no CLI binary may run when all vendors are excluded')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================================
// P0-3: grok --mode plan flags & PermissionCancelled / stop_reason=cancelled detection
// ============================================================================

test('P0-3: grok plan mode uses --always-approve --disallowed-tools write,search_replace --no-plan and prompt guard', () => {
  const cwd = os.tmpdir()
  const planSpec = buildHeadlessCommandSpec(
    { id: 'grok', orcaAgent: 'grok' },
    { prompt: 'inspect gh api', cwd, mode: 'plan', effort: 'high' }
  )
  assert.equal(planSpec.cmd, 'grok')
  assert.equal(planSpec.streamProtocol, 'claude-stream-json')
  assert.ok(planSpec.args.includes('--always-approve'))
  assert.equal(planSpec.args[planSpec.args.indexOf('--disallowed-tools') + 1], 'write,search_replace')
  assert.ok(planSpec.args.includes('--no-plan'))
  assert.equal(planSpec.args.includes('--permission-mode'), false)
  assert.match(planSpec.args[1], /^\[只读规划模式，禁止修改任何文件\]\ninspect gh api$/)

  const buildSpec = buildHeadlessCommandSpec(
    { id: 'grok', orcaAgent: 'grok' },
    { prompt: 'edit file', cwd, mode: 'build' }
  )
  assert.ok(buildSpec.args.includes('--always-approve'))
  assert.equal(buildSpec.args.includes('--disallowed-tools'), false)
  assert.equal(buildSpec.args.includes('--no-plan'), false)
  assert.equal(buildSpec.args[1], 'edit file')
})

test('P0-3: parseStructuredCliEvent and runHeadlessWorker fail explicitly on stop_reason=cancelled / PermissionCancelled / toolNotRun=cancelled', async () => {
  const evResultCancelled = parseStructuredCliEvent(
    JSON.stringify({ type: 'result', is_error: false, stop_reason: 'cancelled', result: '我将开始调研...' }),
    'claude-stream-json'
  )
  assert.ok(evResultCancelled?.errorMessage, 'result with stop_reason=cancelled must emit errorMessage')
  assert.match(evResultCancelled.errorMessage, /PermissionCancelled|cancelled/i)

  const evToolNotRun = parseStructuredCliEvent(
    JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', is_error: true, toolNotRun: 'cancelled', content: 'PermissionCancelled: bash requires approval' }
        ]
      }
    }),
    'claude-stream-json'
  )
  assert.ok(evToolNotRun?.errorMessage, 'user tool_result with toolNotRun=cancelled must emit errorMessage')
  assert.match(evToolNotRun.errorMessage, /PermissionCancelled/i)

  const evAssistantCancelled = parseStructuredCliEvent(
    JSON.stringify({
      type: 'assistant',
      message: { stop_reason: 'cancelled', content: [{ type: 'text', text: 'Let me check...' }] }
    }),
    'claude-stream-json'
  )
  assert.ok(evAssistantCancelled?.errorMessage, 'assistant frame with stop_reason=cancelled must emit errorMessage')

  // End-to-end runHeadlessWorker: even if CLI exits 0 with intro text after PermissionCancelled, res.ok MUST be false!
  const res = await runHeadlessWorker({
    agent: { id: 'grok', label: 'Grok', orcaAgent: 'grok' },
    prompt: 'check repo',
    cwd: os.tmpdir(),
    mode: 'plan',
    spawnImpl: () => {
      const child = makeMockChild()
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'system', subtype: 'init', model: 'grok-4.7' })}\n`)
        child.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'user',
            message: { content: [{ type: 'tool_result', toolNotRun: 'cancelled', content: 'PermissionCancelled' }] }
          })}\n`
        )
        child.stdout.emit(
          'data',
          `${JSON.stringify({ type: 'result', is_error: false, stop_reason: 'cancelled', result: '已尝试运行命令但被取消' })}\n`
        )
        child.emit('close', 0)
      })
      return child
    }
  })
  assert.equal(res.ok, false, 'PermissionCancelled with exit 0 must NOT silently succeed')
  assert.equal(res.exitCode, 1)
  assert.match(res.error, /PermissionCancelled/i)
})

// ============================================================================
// P0-4: pi / omp JSONL streaming progress & zcode stderr-noise idle guard
// ============================================================================

test('P0-4: pi and omp use --mode json + --no-session with pi-jsonl protocol and stream live progress', async () => {
  const cwd = os.tmpdir()
  const piSpec = buildHeadlessCommandSpec(
    { id: 'step-5', orcaAgent: 'pi', model: 'stepfun/step-5' },
    { prompt: 'research', cwd, mode: 'plan', effort: 'high' }
  )
  assert.equal(piSpec.cmd, 'pi')
  assert.equal(piSpec.streamProtocol, 'pi-jsonl')
  assert.ok(piSpec.args.includes('--no-session'))
  assert.equal(piSpec.args[piSpec.args.indexOf('--mode') + 1], 'json')
  assert.equal(piSpec.args[piSpec.args.indexOf('--exclude-tools') + 1], 'edit,write')

  const ompSpec = buildHeadlessCommandSpec(
    { id: 'doubao-21', orcaAgent: 'omp', model: 'doubao-seed-evolving' },
    { prompt: 'research', cwd, mode: 'plan' }
  )
  assert.equal(ompSpec.cmd, 'omp')
  assert.equal(ompSpec.streamProtocol, 'pi-jsonl')
  assert.ok(ompSpec.args.includes('--no-session'))
  assert.equal(ompSpec.args[ompSpec.args.indexOf('--mode') + 1], 'json')
  assert.equal(ompSpec.args[ompSpec.args.indexOf('--model') + 1], 'doubao/doubao-seed-evolving')
  assert.match(ompSpec.args.at(-1), /只读规划模式/)

  // Verify pi-jsonl parser events
  assert.equal(
    parseStructuredCliEvent(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'git log -n 5' } }), 'pi-jsonl')?.progressLine,
    '调用 bash: git log -n 5'
  )
  assert.match(
    parseStructuredCliEvent(
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'analyzing codebase' } }),
      'pi-jsonl'
    )?.progressLine || '',
    /思考中: analyzing codebase/
  )
  const retryFail = parseStructuredCliEvent(
    JSON.stringify({ type: 'auto_retry_end', success: false, finalError: '529 overloaded' }),
    'pi-jsonl'
  )
  assert.equal(retryFail?.errorMessage, '529 overloaded')

  // Verify streaming pi-jsonl worker survives past idleTimeoutMs because JSONL events keep lastActivityAt fresh
  const progressEvents = []
  const res = await runHeadlessWorker({
    agent: { id: 'step-5', label: 'Step-5', orcaAgent: 'pi', model: 'stepfun/step-5' },
    prompt: 'deep research',
    cwd,
    mode: 'plan',
    idleTimeoutMs: 120,
    watchdogIntervalMs: 50,
    onProgress: (ev) => progressEvents.push(ev.tail),
    spawnImpl: () => {
      const child = makeMockChild()
      setTimeout(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'session', version: 3, id: 's1' })}\n`)
        child.stdout.emit('data', `${JSON.stringify({ type: 'tool_execution_start', toolName: 'read', args: { path: 'README.md' } })}\n`)
      }, 40)
      setTimeout(() => {
        child.stdout.emit(
          'data',
          `${JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Drafting findings' } })}\n`
        )
      }, 100)
      setTimeout(() => {
        child.stdout.emit(
          'data',
          `${JSON.stringify({
            type: 'agent_end',
            willRetry: false,
            messages: [
              { role: 'user', content: 'deep research' },
              { role: 'assistant', model: 'stepfun/step-5', content: [{ type: 'text', text: 'Step-5 final structured report' }] }
            ]
          })}\n`
        )
        child.emit('close', 0)
      }, 170)
      return child
    }
  })
  assert.equal(res.ok, true, `active streaming pi worker must not idle-timeout: ${res.error}`)
  assert.equal(res.output, 'Step-5 final structured report')
  assert.equal(res.runtimeModel?.model, 'stepfun/step-5')
  assert.ok(progressEvents.length >= 1)
  assert.ok(progressEvents.every((l) => !l.includes('{"type":')))

  // Verify extractReadableOutput understands pi-jsonl too
  const extracted = extractReadableOutput(
    `${JSON.stringify({ type: 'agent_start' })}\n${JSON.stringify({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Clean OMP answer' }] }] })}\n`,
    'pi-jsonl'
  )
  assert.equal(extracted, 'Clean OMP answer')
})

test('P0-4: zcode stderr noise (ZCode Built-in skipped/stale) does NOT reset idle watchdog or pollute extractBestCliError', async () => {
  const errSummary = extractBestCliError(
    'ZCode Built-in skipped (not-due)\nZCode Built-in stale revision=52 source=CDN\nError: You’ve reached your free Grok Build usage limit for now.\nZCode Built-in skipped (not-due)\n',
    '',
    'exit 1'
  )
  assert.match(errSummary, /usage limit/i)
  assert.doesNotMatch(errSummary, /ZCode Built-in skipped/i)

  // Hung zcode emitting only periodic stderr noise must STILL trip idleTimeoutMs cleanly
  let noiseInterval = null
  const res = await runHeadlessWorker({
    agent: { id: 'glm-53', label: 'GLM', orcaAgent: 'zcode' },
    prompt: 'hung task',
    cwd: os.tmpdir(),
    mode: 'plan',
    idleTimeoutMs: 140,
    watchdogIntervalMs: 50,
    spawnImpl: () => {
      const child = makeMockChild()
      noiseInterval = setInterval(() => {
        child.stderr.emit('data', 'ZCode Built-in skipped (not-due)\nZCode Built-in stale revision=52 source=CDN\n')
      }, 35)
      const origKill = child.kill
      child.kill = (sig) => {
        if (noiseInterval) clearInterval(noiseInterval)
        origKill(sig)
      }
      return child
    }
  })
  if (noiseInterval) clearInterval(noiseInterval)
  assert.equal(res.ok, false)
  assert.equal(res.idleTimedOut, true, 'pure ZCode Built-in stderr noise must NOT keep a hung worker alive indefinitely')
})
