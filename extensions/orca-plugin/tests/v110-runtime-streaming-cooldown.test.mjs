/**
 * tests/v110-runtime-streaming-cooldown.test.mjs — Conductor v11.0
 *
 * Covers:
 *   1. Anti-spam delta coalescing for `zcode-stream-json` (`model.streaming`) and
 *      `pi-jsonl` (`thinking_delta` / `text_delta`): never emits 1-2 char fragments,
 *      keeps `lastActivityAt` fresh on every chunk, flushes coherent lines on newline /
 *      >=48 chars / throttle window.
 *   2. Unified `zcode-stream-json` `tool.updated` parsing across nested name fields
 *      (`p.toolName`, `p.name`, `p.tool.name`, `p.toolCall.name`, `p.call.name`) and
 *      JSON-string `input`/`arguments`.
 *   3. Chinese quota exhaustion detection (`[1308]`, `使用上限`, `限额将在...重置`, etc.),
 *      `parseQuotaResetMs` bounded cooldown (`15m..6h`, fallback `DEFAULT_QUOTA_COOLDOWN_MS`),
 *      and automatic reset-time TTL in `recordVendorCooldown`.
 *   4. `bin/sa-worker` E2E: `--role review` verdict prompt rule, `SA_BLACKBOARD_BRIEF_FILE`
 *      injection (3200 char cap), `aoci.txt` 2-line read-only hint, clean failure summary
 *      (no duplicated `[sa-worker] failover:` banners), and 4800s sliding maxTimeoutMs cap.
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
  DEFAULT_QUOTA_COOLDOWN_MS,
  extractBestCliError,
  isQuotaExhaustionError,
  parseQuotaResetMs,
  parseStructuredCliEvent,
  readActiveVendorCooldowns,
  recordVendorCooldown,
  runHeadlessWorker
} from '../worker/runtime/index.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '..', 'bin', 'sa-worker')

function createMockSpawn(driverFn) {
  return (_cmd, _args, _opts) => {
    const child = new EventEmitter()
    child.pid = 515151
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { write() {}, end() {} }
    child.kill = () => {
      setTimeout(() => child.emit('close', null), 10)
    }
    queueMicrotask(() => driverFn(child))
    return child
  }
}

function writeExecutable(filePath, scriptBody) {
  fs.writeFileSync(filePath, scriptBody, { encoding: 'utf8', mode: 0o755 })
  fs.chmodSync(filePath, 0o755)
}

// ============================================================================
// 1. Streaming delta anti-spam coalescing & zcode tool.updated unification
// ============================================================================

test('v11.0 parseStructuredCliEvent marks zcode/pi streaming deltas with silentDelta & unifies zcode tool.updated', () => {
  const zText = parseStructuredCliEvent(
    JSON.stringify({ type: 'model.streaming', payload: { delta: '区域' } }),
    'zcode-stream-json'
  )
  assert.equal(zText.silentDelta, true)
  assert.equal(zText.deltaKind, 'text')
  assert.equal(zText.deltaText, '区域')

  const zReason = parseStructuredCliEvent(
    JSON.stringify({ type: 'model.streaming', payload: { reasoning: '分析模块边界' } }),
    'zcode-stream-json'
  )
  assert.equal(zReason.silentDelta, true)
  assert.equal(zReason.deltaKind, 'thinking')
  assert.equal(zReason.deltaText, '分析模块边界')

  const piThink = parseStructuredCliEvent(
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '.' } }),
    'pi-jsonl'
  )
  assert.equal(piThink.silentDelta, true)
  assert.equal(piThink.deltaKind, 'thinking')
  assert.equal(piThink.deltaText, '.')

  const piText = parseStructuredCliEvent(
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '2' } }),
    'pi-jsonl'
  )
  assert.equal(piText.silentDelta, true)
  assert.equal(piText.deltaKind, 'text')
  assert.equal(piText.deltaText, '2')

  // zcode tool.updated across all nested name shapes & JSON-string input/arguments
  assert.equal(
    parseStructuredCliEvent(
      JSON.stringify({ type: 'tool.updated', payload: { toolName: 'Bash', input: { command: 'git status -sb' } } }),
      'zcode-stream-json'
    )?.progressLine,
    '⚡ Bash: git status -sb'
  )
  assert.equal(
    parseStructuredCliEvent(
      JSON.stringify({
        type: 'tool.updated',
        payload: { name: 'Read', input: '{"file_path":"worker/runtime/cli-runner.mjs"}' }
      }),
      'zcode-stream-json'
    )?.progressLine,
    '📖 Read: worker/runtime/cli-runner.mjs'
  )
  assert.equal(
    parseStructuredCliEvent(
      JSON.stringify({
        type: 'tool.updated',
        payload: { tool: { name: 'Edit' }, arguments: '{"path":"bin/sa-worker"}' }
      }),
      'zcode-stream-json'
    )?.progressLine,
    '✏️ Edit: bin/sa-worker'
  )
  assert.equal(
    parseStructuredCliEvent(
      JSON.stringify({
        type: 'tool.updated',
        payload: { toolCall: { name: 'mcp__codegraph__explore', arguments: '{"query":"parseQuotaResetMs"}' } }
      }),
      'zcode-stream-json'
    )?.progressLine,
    '🔌 MCP codegraph/explore: parseQuotaResetMs'
  )
  assert.equal(
    parseStructuredCliEvent(
      JSON.stringify({
        type: 'tool.updated',
        payload: { call: { name: 'Bash', input: '{"cmd":"node --test"}' } }
      }),
      'zcode-stream-json'
    )?.progressLine,
    '⚡ Bash: node --test'
  )
  // Empty/nameless tool.updated status frame must be ignored instead of emitting "调用工具 tool"
  assert.deepEqual(
    parseStructuredCliEvent(
      JSON.stringify({ type: 'tool.updated', payload: { status: 'running' } }),
      'zcode-stream-json'
    ),
    { ignored: true }
  )
})

test('v11.0 runHeadlessWorker suppresses 1-2 char token spam while preserving liveness and coalescing coherent lines', async () => {
  // Case A: zcode sends 1-2 char noisy deltas across > idleTimeoutMs -> survives liveness, ZERO fragment progress lines!
  const spamProgress = []
  const zcodeRes = await runHeadlessWorker({
    agent: { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    prompt: 'check spam',
    cwd: os.tmpdir(),
    timeoutMs: 3000,
    idleTimeoutMs: 120,
    watchdogIntervalMs: 40,
    deltaFlushIntervalMs: 4000,
    onProgress: ({ tail }) => spamProgress.push(tail),
    spawnImpl: createMockSpawn((child) => {
      const tinyTokens = ['2\n', '区域\n', '.\n', 'a', 'b', '\n']
      let idx = 0
      const iv = setInterval(() => {
        if (idx < tinyTokens.length) {
          child.stdout.emit(
            'data',
            `${JSON.stringify({ type: 'model.streaming', payload: { delta: tinyTokens[idx++] } })}\n`
          )
          return
        }
        clearInterval(iv)
        // Now emit a coherent 52-char line token by token
        const coherent = 'Checking runtime streaming parser and cooldown store'
        for (const ch of coherent) {
          child.stdout.emit('data', `${JSON.stringify({ type: 'model.streaming', payload: { delta: ch } })}\n`)
        }
        setTimeout(() => {
          child.stdout.emit('data', `${JSON.stringify({ type: 'result', response: 'Clean ZCode output' })}\n`)
          child.emit('close', 0)
        }, 25)
      }, 30)
    })
  })
  assert.equal(zcodeRes.ok, true, `active tiny-token stream must not idle-timeout: ${zcodeRes.error}`)
  assert.equal(zcodeRes.output, 'Clean ZCode output')
  const emittedLines = spamProgress.flatMap((t) => String(t).split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
  assert.equal(emittedLines.includes('2'), false, 'must never emit 1-char "2" fragment')
  assert.equal(emittedLines.includes('区域'), false, 'must never emit 2-char "区域" fragment')
  assert.equal(emittedLines.includes('.'), false, 'must never emit 1-char "." fragment')
  assert.ok(
    emittedLines.some((l) => l.includes('Checking runtime streaming parser and cooldown')),
    `expected coalesced >=48-char coherent line in progress, got: ${JSON.stringify(emittedLines)}`
  )

  // Case B: pi-jsonl thinking_delta single-dot spam suppressed, coherent thinking line flushed once on newline
  const piProgress = []
  const piRes = await runHeadlessWorker({
    agent: { id: 'step-5', orcaAgent: 'pi', vendor: 'stepfun' },
    prompt: 'check pi coalescing',
    cwd: os.tmpdir(),
    timeoutMs: 3000,
    deltaFlushIntervalMs: 4000,
    onProgress: ({ tail }) => piProgress.push(tail),
    spawnImpl: createMockSpawn((child) => {
      const frames = [
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '.' } },
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '\n' } },
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '正在排查' } },
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '流式缓冲问题\n' } },
        // Immediate second newline within 4s throttle window should be throttled (not spammed)
        { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '紧接着第二行高频思考\n' } },
        {
          type: 'agent_end',
          willRetry: false,
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Pi final answer' }] }]
        }
      ]
      for (const f of frames) {
        child.stdout.emit('data', `${JSON.stringify(f)}\n`)
      }
      child.emit('close', 0)
    })
  })
  assert.equal(piRes.ok, true)
  const piLines = piProgress.flatMap((t) => String(t).split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
  assert.equal(piLines.some((l) => l === '思考中: .'), false, 'must never emit "思考中: ." spam')
  assert.ok(piLines.some((l) => l === '思考中: 正在排查流式缓冲问题'))
  assert.equal(
    piLines.some((l) => l.includes('紧接着第二行高频思考')),
    false,
    'rapid delta lines inside 4s throttle window must be suppressed'
  )
})

// ============================================================================
// 2. Chinese quota exhaustion detection + parseQuotaResetMs + recordVendorCooldown
// ============================================================================

test('v11.0 isQuotaExhaustionError matches Chinese quota errors and [1308]', () => {
  assert.equal(
    isQuotaExhaustionError('[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-21 02:47:07 重置。]'),
    true
  )
  assert.equal(isQuotaExhaustionError('已达到今日调用上限，请切换模型'), true)
  assert.equal(isQuotaExhaustionError('已触发使用上限'), true)
  assert.equal(isQuotaExhaustionError('您的限额将在 2026-12-21 05:00:00 重置'), true)
  assert.equal(isQuotaExhaustionError('请求超出每分钟限额'), true)
  assert.equal(isQuotaExhaustionError('API error [1308] rejected'), true)
  assert.equal(isQuotaExhaustionError('TypeError: cannot read properties of undefined'), false)
})

test('v11.0 parseQuotaResetMs parses local & ISO timestamps with 15m..6h bounds and fallback', () => {
  const MIN = 15 * 60 * 1000
  const MAX = 6 * 60 * 60 * 1000

  // Local YYYY-MM-DD HH:MM:SS inside bounds (~1h 17m 7s)
  const nowLocal = new Date(2026, 11, 21, 1, 30, 0, 0).getTime()
  const expectedMs = new Date(2026, 11, 21, 2, 47, 7, 0).getTime() - nowLocal
  assert.equal(
    parseQuotaResetMs('[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-21 02:47:07 重置。]', nowLocal),
    expectedMs
  )

  // Log prefix timestamp before reset timestamp must pick the reset timestamp
  assert.equal(
    parseQuotaResetMs(
      '[2026-12-21 01:30:01] [1308][已达到 5 小时的使用上限。您的限额将在 2026-12-21 02:47:07 重置。]',
      nowLocal
    ),
    expectedMs
  )

  // ISO-8601 UTC timestamp (2h away)
  const nowUtc = Date.parse('2026-12-21T02:00:00Z')
  assert.equal(parseQuotaResetMs('Rate limit resets at 2026-12-21T04:00:00Z', nowUtc), 2 * 3600 * 1000)

  // Clamped UP to 15m when reset is only 3 minutes away
  assert.equal(parseQuotaResetMs('Resets at 2026-12-21T02:03:00Z', nowUtc), MIN)

  // Clamped DOWN to 6h when reset is 14 hours away
  assert.equal(parseQuotaResetMs('Resets at 2026-12-21T16:00:00Z', nowUtc), MAX)

  // Past timestamp or missing timestamp -> fallback DEFAULT_QUOTA_COOLDOWN_MS
  assert.equal(parseQuotaResetMs('Resets at 2026-12-21T01:00:00Z', nowUtc), DEFAULT_QUOTA_COOLDOWN_MS)
  assert.equal(parseQuotaResetMs('generic quota exceeded without date', nowUtc), DEFAULT_QUOTA_COOLDOWN_MS)
  assert.equal(parseQuotaResetMs('invalid date 2026-99-99 99:99:99', nowUtc), DEFAULT_QUOTA_COOLDOWN_MS)
})

test('v11.0 recordVendorCooldown automatically applies parseQuotaResetMs when ttlMs is omitted', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v110-cooldown-'))
  try {
    const cooldownPath = path.join(tmpDir, 'vendor-cooldowns.json')
    const nowLocal = new Date(2026, 11, 21, 1, 0, 0, 0).getTime()
    const targetReset = new Date(2026, 11, 21, 3, 15, 0, 0).getTime()
    const expectedDelta = targetReset - nowLocal // 2h 15m

    const entry = recordVendorCooldown({
      vendor: 'zhipu',
      agentId: 'glm-53',
      reason: '[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-21 03:15:00 重置。]',
      cooldownPath,
      nowMs: nowLocal
    })
    assert.ok(entry)
    assert.equal(entry.expiresAt - entry.recordedAt, expectedDelta)

    // Still active at +2h, expired at +2h 16m
    const activeAt2h = readActiveVendorCooldowns({ cooldownPath, nowMs: nowLocal + 2 * 3600 * 1000 })
    assert.ok(activeAt2h.zhipu)
    const activeAfterReset = readActiveVendorCooldowns({ cooldownPath, nowMs: targetReset + 60_000 })
    assert.equal(activeAfterReset.zhipu, undefined)

    // Explicit ttlMs still takes precedence over parsed timestamp
    const overrideEntry = recordVendorCooldown({
      vendor: 'zhipu',
      agentId: 'glm-53',
      reason: '[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-21 03:15:00 重置。]',
      ttlMs: 90_000,
      cooldownPath,
      nowMs: nowLocal
    })
    assert.equal(overrideEntry.expiresAt - overrideEntry.recordedAt, 90_000)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================================
// 3. extractBestCliError & bin/sa-worker E2E hooks
// ============================================================================

test('v11.0 extractBestCliError strips [sa-worker] banners and prioritizes Chinese quota errors', () => {
  const err = extractBestCliError(
    [
      '[sa-worker] agent=glm-53 (GLM, vendor=zhipu)',
      '[sa-worker] failover: grok failed (quota exceeded) -> glm-53 (GLM)',
      '[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-21 02:47:07 重置。]',
      '[sa-worker] failed: stale banner'
    ].join('\n'),
    ''
  )
  assert.match(err, /\[1308\]/)
  assert.doesNotMatch(err, /\[sa-worker\]/)
})

test('v11.0 sa-worker E2E: --role review verdict, SA_BLACKBOARD_BRIEF_FILE, aoci.txt hint, clean failure & reset cooldown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v110-saworker-e2e-'))
  const fakeHome = path.join(tmpDir, 'home')
  const fakeBin = path.join(tmpDir, 'bin')
  const repoDir = path.join(tmpDir, 'repo')
  const promptDump = path.join(tmpDir, 'captured-prompt.txt')
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  const cooldownFile = path.join(tmpDir, 'cooldowns.json')
  const blackboardFile = path.join(tmpDir, 'blackboard-brief.md')

  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(fakeBin, { recursive: true })
    fs.mkdirSync(repoDir, { recursive: true })

    // Create aoci.txt in cwd and a >3200-char blackboard brief file
    fs.writeFileSync(path.join(repoDir, 'aoci.txt'), 'src/app.mjs[CORE]: F:entry\n', 'utf8')
    const longBrief = `FACT_START_${'X'.repeat(3500)}_TAIL_SHOULD_TRUNCATE`
    fs.writeFileSync(blackboardFile, `  ${longBrief}  \n`, 'utf8')

    // Stub zcode: dumps the prompt argument ($2 after -p) to promptDump and returns clean result
    writeExecutable(
      path.join(fakeBin, 'zcode'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
if (pIdx !== -1 && args[pIdx + 1]) {
  fs.writeFileSync(${JSON.stringify(promptDump)}, args[pIdx + 1], 'utf8');
}
console.log(JSON.stringify({ type: 'result', response: 'Review complete.\\nVERDICT: APPROVE' }));
`
    )

    // Stub grok: fails with Chinese [1308] quota error + future reset timestamp + noisy [sa-worker] failover banner
    const futureDate = new Date(Date.now() + 2 * 3600 * 1000)
    const pad = (n) => String(n).padStart(2, '0')
    const futureTs = `${futureDate.getFullYear()}-${pad(futureDate.getMonth() + 1)}-${pad(futureDate.getDate())} ${pad(futureDate.getHours())}:${pad(futureDate.getMinutes())}:${pad(futureDate.getSeconds())}`
    writeExecutable(
      path.join(fakeBin, 'grok'),
      `#!/bin/sh
echo "[sa-worker] failover: prev failed (noise) -> grok" >&2
echo "[1308][已达到 5 小时的使用上限。您的限额将在 ${futureTs} 重置。]" >&2
exit 1
`
    )

    const roster = [
      { id: 'glm-53', label: 'GLM', vendor: 'zhipu', kind: 'native', orcaAgent: 'zcode', model: null, available: true, depleted: false, remainingPct: 90, roles: ['review'], score: 95 },
      { id: 'grok', label: 'Grok', vendor: 'xai', kind: 'native', orcaAgent: 'grok', model: null, available: true, depleted: false, remainingPct: 85, roles: ['review'], score: 90 }
    ]
    fs.writeFileSync(rosterFile, JSON.stringify(roster, null, 2), 'utf8')
    fs.writeFileSync(
      policyFile,
      JSON.stringify({ quotaHardStopPct: 95, disabledVendors: [], rolePreferences: { review: ['glm-53', 'grok'] } }, null, 2),
      'utf8'
    )

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      SA_ROSTER_JSON: rosterFile,
      SA_ROUTING_POLICY: policyFile,
      SA_VENDOR_COOLDOWN_PATH: cooldownFile,
      SA_BLACKBOARD_BRIEF_FILE: blackboardFile
    }
    delete baseEnv.SA_QUOTA_COOLDOWN_MS

    // Case 1: --role review + SA_BLACKBOARD_BRIEF_FILE + aoci.txt in cwd
    const run1 = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--agent', 'glm-53', '--role', 'review', '--cwd', repoDir, 'audit runtime changes'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.match(run1.stdout, /VERDICT: APPROVE/)
    const captured = fs.readFileSync(promptDump, 'utf8')
    assert.match(captured, /VERDICT: APPROVE/)
    assert.match(captured, /VERDICT: CHANGES_REQUESTED/)
    assert.match(captured, /VERDICT: REJECT/)
    assert.match(captured, /### 共享会话黑板（按需参考，只读\/增量写回）/)
    assert.match(captured, /FACT_START_/)
    assert.doesNotMatch(captured, /TAIL_SHOULD_TRUNCATE/, 'blackboard brief must be capped at 3200 chars')
    assert.match(captured, /aoci\.txt/)
    assert.match(captured, /aoci\.code\.txt/)
    assert.match(captured, /aoci\.\*\.txt/)

    // Case 2: Failing worker with [sa-worker] failover banner in stderr -> clean single-line final failure + ~120m cooldown
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [SA_WORKER_BIN, '--agent', 'grok', '--role', 'implement', '--exclude-vendor', 'zhipu', '--cwd', tmpDir, 'do work'],
        { env: { ...baseEnv, SA_BLACKBOARD_BRIEF_FILE: '' }, cwd: tmpDir }
      ),
      (err) => {
        assert.equal(err.code, 1)
        const stderr = String(err.stderr || '')
        const failedLine = stderr
          .split(/\r?\n/)
          .find((l) => l.startsWith('[sa-worker] failed:'))
        assert.ok(failedLine, `expected [sa-worker] failed: line in stderr: ${stderr}`)
        assert.doesNotMatch(failedLine, /\[sa-worker\] failover:/, 'final failure must not duplicate failover banner')
        assert.match(failedLine, /\[1308\]/)
        return true
      }
    )

    const cd = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'))
    assert.ok(cd.vendors?.xai, 'Chinese [1308] quota error must record cooldown')
    const recordedDurationMs = cd.vendors.xai.expiresAt - cd.vendors.xai.recordedAt
    assert.ok(
      recordedDurationMs >= 100 * 60 * 1000 && recordedDurationMs <= 130 * 60 * 1000,
      `expected ~120m cooldown parsed from reset timestamp, got ${Math.round(recordedDurationMs / 60000)}m`
    )

    // Case 3: Verify sa-worker sliding maxTimeoutMs cap uses 4800_000 floor
    const saWorkerSrc = fs.readFileSync(SA_WORKER_BIN, 'utf8')
    assert.match(saWorkerSrc, /maxTimeoutMs:\s*Math\.min\(7200_000,\s*Math\.max\(timeoutMs \* 2,\s*4800_000\)\)/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
