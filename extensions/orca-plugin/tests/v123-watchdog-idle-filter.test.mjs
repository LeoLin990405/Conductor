/**
 * tests/v123-watchdog-idle-filter.test.mjs — Conductor v12.3.0
 *
 * Covers:
 *   1. Deterministic process classification (`classifyProcessCommand`) across resident stdio MCP
 *      servers, `sleep` pollers / sleep-only shell loops, worker CLIs, and real test runners
 *      whose paths/args mention `mcp`.
 *   2. O(N) `parsePsProcessEntries` multi-space command parsing and `analyzeProcessGroupEntries`
 *      tree analysis (including bottom-up shell wrapper promotion & worker harness spine detection).
 *   3. Smart Watchdog idle-polling guard in `runFreehandBash`:
 *      - Sustained `sleep` + resident MCP tree suppresses auto-extension (both `autoExtend` and
 *        `registerExtender.extend`), emits `idlePollingDetected: true`, and logs a one-time warning.
 *      - Genuine CPU-active work (`idleOnlyTree: false`) preserves full auto-extension.
 *      - Transition from idle polling back to genuine active work resets `idlePollingStreak` and
 *        restores auto-extension.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import test from 'node:test'

import * as orchestratorBarrel from '../worker/orchestrator/index.mjs'
import {
  analyzeProcessGroupEntries,
  classifyProcessCommand,
  parsePsProcessEntries,
  probeProcessGroupActivity,
  runFreehandBash
} from '../worker/orchestrator/process-watchdog.mjs'

function createMockSpawn(driverFn) {
  return (_cmd, _args, _opts) => {
    const child = new EventEmitter()
    child.pid = 515151
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { write() {}, end() {} }
    child.killedWith = []
    child.kill = (sig) => {
      child.killedWith.push(sig)
      setTimeout(() => child.emit('close', null), 10)
    }
    // Mirror real ChildProcess event-loop ref semantics until 'close' so unref'd watchdog timers can fire
    const keepAlive = setInterval(() => {}, 1000)
    child.once('close', () => clearInterval(keepAlive))
    queueMicrotask(() => driverFn(child))
    return child
  }
}

test('v12.3 orchestrator barrel exports process-watchdog pure helpers with referential identity', () => {
  assert.strictEqual(orchestratorBarrel.classifyProcessCommand, classifyProcessCommand)
  assert.strictEqual(orchestratorBarrel.analyzeProcessGroupEntries, analyzeProcessGroupEntries)
  assert.strictEqual(orchestratorBarrel.parsePsProcessEntries, parsePsProcessEntries)
  assert.strictEqual(orchestratorBarrel.probeProcessGroupActivity, probeProcessGroupActivity)
  assert.strictEqual(orchestratorBarrel.runFreehandBash, runFreehandBash)
})

test('v12.3 classifyProcessCommand accurately separates resident MCPs, sleep pollers, and active work (including mcp test runners)', () => {
  const residentMcpCommands = [
    '/usr/local/bin/memfw-mcp --vault /srv/memfw/vault',
    '/opt/tools/craft-anything-cli mcp --stdio',
    'rea mcp --workspace /srv/app',
    '/opt/homebrew/bin/node /srv/codegraph/codegraph.js serve --mcp',
    '/opt/bin/ocr-mcp',
    '/opt/bin/crossdesk-mcp --headless',
    'python3 /srv/blurt/mcp_server.py',
    '/opt/bin/notebook-mcp',
    '/opt/bin/opencat-mcp',
    'zcode-mcp --stdio',
    'npx -y @modelcontextprotocol/server-filesystem /srv/workspace',
    'node /srv/tools/mcp-server/dist/index.js',
    'node /srv/tools/custom-bridge.mjs --mcp',
    '/bin/sh -c "exec /usr/local/bin/memfw-mcp --stdio"'
  ]
  for (const cmd of residentMcpCommands) {
    assert.equal(classifyProcessCommand(cmd), 'resident_mcp', `expected resident_mcp for: ${cmd}`)
  }

  const sleepCommands = [
    'sleep 598',
    '/bin/sleep 598',
    '/usr/bin/env sleep 120',
    'coreutils sleep 60',
    '/opt/homebrew/bin/gsleep 30',
    '/bin/zsh -c sleep 598',
    '/bin/zsh -l -c "sleep 598"',
    '/bin/bash -c "while true; do sleep 30; date; done"',
    '/bin/sh -c "sleep 598 && echo waiting"'
  ]
  for (const cmd of sleepCommands) {
    assert.equal(classifyProcessCommand(cmd), 'sleep', `expected sleep for: ${cmd}`)
  }

  const activeWorkCommands = [
    // Real test runners whose paths/args mention `mcp` MUST NEVER be misclassified as resident_mcp
    'pytest tests/test_mcp_server.py',
    'python3 -m pytest tests/mcp-server.py -q',
    'uv run pytest tests/test_mcp_server.py',
    'node --test tests/v123-worker-mcp-isolation.test.mjs',
    'node --test tests/mcp-server.test.mjs',
    'cargo test mcp_server',
    'go test ./pkg/mcp/...',
    'npx vitest run tests/mcp-server.spec.ts',
    'jest tests/mcp-server.test.js',
    'npm test -- mcp-server',
    // Worker CLIs (even when flags/prompts mention --mcp-config or MCP names)
    'claude -p --output-format stream-json --mcp-config /tmp/empty-mcp.json "fix memfw-mcp"',
    'node /srv/conductor/bin/sa-worker --agent claude --role implement "fix mcp_server.py"',
    '/bin/sh -c \'sa-worker --agent claude "audit craft-anything-cli mcp"\'',
    // Standard build/VCS tools & sleep-before-real-work
    'cargo build --release',
    'git diff src/mcp_server.py',
    'rg memfw-mcp src/',
    '/bin/sh -c "sleep 1 && cargo build"',
    '/bin/sh -c "sleep 1 && pytest tests/test_mcp_server.py"',
    'node -e "const x = 1; console.log(x)"'
  ]
  for (const cmd of activeWorkCommands) {
    assert.equal(classifyProcessCommand(cmd), 'active_work', `expected active_work for: ${cmd}`)
  }
})

test('v12.3 parsePsProcessEntries parses multi-space command tails in O(N) safely', () => {
  const samplePs = [
    '  100     1   100   0:01.25 /opt/homebrew/bin/node /srv/conductor/bin/sa-worker --agent claude   --role   implement "keep  spaces"',
    '  101   100   101   0:12.50 claude -p --output-format stream-json',
    '  102   101   101 1-02:03:04 /usr/local/bin/memfw-mcp --vault   /srv/my vault/data',
    'bad header line that should be skipped',
    '  103   101   101   0:00.00 /bin/zsh -c sleep 598',
    '  104   103   101   0:00.00 sleep 598'
  ].join('\n')

  const entries = parsePsProcessEntries(samplePs)
  assert.equal(entries.length, 5)
  assert.equal(entries[0].pid, '100')
  assert.equal(entries[0].cpuSec, 1.25)
  assert.match(entries[0].command, /--role   implement "keep  spaces"$/)
  assert.equal(entries[2].cpuSec, 93784)
  assert.match(entries[2].command, /\/srv\/my vault\/data$/)
})

test('v12.3 analyzeProcessGroupEntries isolates live incident tree (sa-worker + claude + 12 MCPs + 3 zsh->sleep) vs mixed active tree', () => {
  const mcpCommands = [
    '/usr/local/bin/memfw-mcp --vault /srv/vault',
    '/opt/bin/craft-anything-cli mcp',
    '/opt/bin/rea mcp',
    'node /srv/codegraph/codegraph.js serve --mcp',
    '/opt/bin/ocr-mcp',
    '/opt/bin/crossdesk-mcp',
    'python3 /srv/blurt/mcp_server.py',
    '/opt/bin/notebook-mcp',
    '/opt/bin/opencat-mcp',
    '/opt/bin/zcode-mcp',
    'npx @modelcontextprotocol/server-filesystem /srv/repo',
    'node /srv/mcp-server/index.js'
  ]

  // 1. Realistic live snapshot: sa-worker (root) + claude -p + 12 MCPs + 3 (zsh -> sleep 598)
  const liveEntries = [
    { pid: 100, ppid: 1, pgid: 100, timeStr: '0:00.20', command: 'node /srv/conductor/bin/sa-worker --agent claude "task"' },
    { pid: 101, ppid: 100, pgid: 101, timeStr: '0:02.10', command: 'claude -p --output-format stream-json' },
    ...mcpCommands.map((cmd, idx) => ({
      pid: 200 + idx,
      ppid: 101,
      pgid: 101,
      timeStr: '0:00.01',
      command: cmd
    })),
    // 3 zsh wrappers -> 3 sleep 598 children (one with a non-trivial wrapper command to test tree-aware promotion!)
    { pid: 300, ppid: 101, pgid: 101, timeStr: '0:00.00', command: '/bin/zsh -c sleep 598' },
    { pid: 301, ppid: 300, pgid: 101, timeStr: '0:00.00', command: 'sleep 598' },
    { pid: 302, ppid: 101, pgid: 101, timeStr: '0:00.00', command: '/bin/zsh -c "echo poll; sleep 598"' },
    { pid: 303, ppid: 302, pgid: 101, timeStr: '0:00.00', command: '/bin/sleep 598' },
    { pid: 304, ppid: 101, pgid: 101, timeStr: '0:00.00', command: '/bin/zsh -l -c "eval $POLL_CMD"' },
    { pid: 305, ppid: 304, pgid: 101, timeStr: '0:00.00', command: 'coreutils sleep 598' },
    // Unrelated OS process outside tree
    { pid: 999, ppid: 1, pgid: 999, timeStr: '10:00.00', command: 'cargo build --release' }
  ]

  const idleSnap = analyzeProcessGroupEntries(liveEntries, 100)
  assert.equal(idleSnap.alive, true)
  assert.equal(idleSnap.rawProcCount, 20)
  assert.equal(idleSnap.activeWorkCount, 2) // sa-worker + claude
  assert.equal(idleSnap.residentMcpCount, 12)
  assert.equal(idleSnap.idleSleepCount, 6) // 3 sleep + 3 sleep-only zsh wrappers
  assert.equal(idleSnap.procCount, 1, 'resident MCPs + sleep pollers must NOT inflate procCount')
  assert.equal(idleSnap.idleOnlyTree, true)

  // Also verify with outer `/bin/sh -c sa-worker ...` wrapper (exact runFreehandBash spawn shape)
  const wrappedEntries = [
    { pid: 99, ppid: 1, pgid: 99, timeStr: '0:00.01', command: '/bin/sh -c sa-worker --agent claude "task"' },
    ...liveEntries.map((e) => (e.pid === 100 ? { ...e, ppid: 99, pgid: 99 } : e))
  ]
  const wrappedSnap = analyzeProcessGroupEntries(wrappedEntries, 99)
  assert.equal(wrappedSnap.alive, true)
  assert.equal(wrappedSnap.rawProcCount, 21)
  assert.equal(wrappedSnap.activeWorkCount, 3)
  assert.equal(wrappedSnap.residentMcpCount, 12)
  assert.equal(wrappedSnap.idleSleepCount, 6)
  assert.equal(wrappedSnap.procCount, 1)
  assert.equal(wrappedSnap.idleOnlyTree, true)

  // 2. Mixed tree: claude + 12 MCPs + real cargo build (or pytest on mcp_server) -> idleOnlyTree = false
  const mixedBuildEntries = [
    { pid: 100, ppid: 1, pgid: 100, timeStr: '0:00.20', command: 'node /srv/conductor/bin/sa-worker --agent claude "build"' },
    { pid: 101, ppid: 100, pgid: 101, timeStr: '0:02.10', command: 'claude -p --output-format stream-json' },
    ...mcpCommands.map((cmd, idx) => ({
      pid: 200 + idx,
      ppid: 101,
      pgid: 101,
      timeStr: '0:00.01',
      command: cmd
    })),
    { pid: 400, ppid: 101, pgid: 101, timeStr: '0:08.50', command: 'cargo build --release' }
  ]
  const mixedBuild = analyzeProcessGroupEntries(mixedBuildEntries, 100)
  assert.equal(mixedBuild.alive, true)
  assert.equal(mixedBuild.rawProcCount, 15)
  assert.equal(mixedBuild.residentMcpCount, 12)
  assert.equal(mixedBuild.idleSleepCount, 0)
  assert.equal(mixedBuild.activeWorkCount, 3) // sa-worker + claude + cargo build
  assert.equal(mixedBuild.procCount, 2) // claude + cargo build
  assert.equal(mixedBuild.idleOnlyTree, false)

  const mixedPytestEntries = [
    ...mixedBuildEntries.slice(0, -1),
    { pid: 401, ppid: 101, pgid: 101, timeStr: '0:04.20', command: 'pytest tests/test_mcp_server.py' }
  ]
  const mixedPytest = analyzeProcessGroupEntries(mixedPytestEntries, 100)
  assert.equal(mixedPytest.idleOnlyTree, false)
  assert.equal(mixedPytest.activeWorkCount, 3)
  assert.equal(mixedPytest.procCount, 2)

  // 3. Dead / missing root returns clean zero breakdown
  const dead = analyzeProcessGroupEntries(liveEntries, 777777)
  assert.equal(dead.alive, false)
  assert.equal(dead.procCount, 0)
  assert.equal(dead.rawProcCount, 0)
  assert.equal(dead.idleOnlyTree, false)
})

test('v12.3 runFreehandBash suppresses auto-extension during sustained sleep+MCP idle polling and emits one-time warning', async () => {
  const progressEvents = []
  let extenderRef = null
  let probeCalls = 0
  let extendAttemptResult = null

  const res = await runFreehandBash({
    command: 'sa-worker --agent claude "stuck poller"',
    cwd: os.tmpdir(),
    idleTimeoutMs: 5000,
    maxTimeoutMs: 320,
    watchdogIntervalMs: 50,
    autoExtend: true,
    autoExtendRatio: 0.55,
    autoExtendStepMs: 600,
    registerExtender: (ext) => {
      extenderRef = ext
    },
    onProgress: (ev) => {
      progressEvents.push(ev)
    },
    activityProbeImpl: async () => {
      probeCalls += 1
      return {
        alive: true,
        cpuSec: 1.0 + probeCalls * 0.05, // negligible CPU delta (0.05 < 0.5)
        activeCpuSec: 1.0 + probeCalls * 0.05,
        procCount: 1,
        rawProcCount: 20,
        activeWorkCount: 2,
        residentMcpCount: 12,
        idleSleepCount: 6,
        idleOnlyTree: true,
        latestMtimeMs: 0
      }
    },
    spawnImpl: createMockSpawn((child) => {
      // Simulate periodic sleep-wakeup stdout chatter that previously fooled the watchdog
      const chatter = setInterval(() => {
        child.stdout.emit('data', 'poll wakeup: still waiting...\n')
      }, 65)
      // Once idle polling is detected (after >= 2 ticks), simulate scheduler calling extender.extend(900)
      const extTimer = setTimeout(() => {
        if (extenderRef) {
          extendAttemptResult = extenderRef.extend(900)
        }
      }, 160)
      child.on('close', () => {
        clearInterval(chatter)
        clearTimeout(extTimer)
      })
    })
  })

  // Auto-extension was suppressed, so runFreehandBash hit the original maxTimeoutMs ceiling cleanly
  assert.equal(res.ok, false)
  assert.equal(res.autoExtensions, 0)
  assert.equal(res.idlePollingDetected, true)
  assert.match(String(res.error || ''), /达到安全总上限/)

  // External auto-extension via registerExtender was also blocked
  assert.ok(extendAttemptResult, 'expected extender.extend(900) to be exercised')
  assert.equal(extendAttemptResult.ok, false)
  assert.equal(extendAttemptResult.suppressed, true)
  assert.equal(extendAttemptResult.reason, 'idle_polling_detected')

  // onProgress carried the additive breakdown fields and emitted the warning exactly ONCE
  assert.ok(progressEvents.some((e) => e.idlePollingDetected === true))
  assert.ok(
    progressEvents.some((e) => e.rawProcCount === 20 && e.residentMcpCount === 12 && e.idleSleepCount === 6 && e.procCount === 1)
  )
  const warnings = progressEvents.filter((e) => /检测到空等轮询（sleep=6, 常驻MCP=12），暂停自动顺延/.test(String(e.tail || '')))
  assert.equal(warnings.length, 1, `expected one-time watchdog warning, got ${warnings.length}`)
  const falseRecoveries = progressEvents.filter((e) => /检测到有效流式输出恢复/.test(String(e.tail || '')))
  assert.equal(falseRecoveries.length, 0, 'sleep-wakeup chatter with idleSleepCount > 0 must never trigger stream recovery')
})

test('v12.3 runFreehandBash still auto-extends maxSec cleanly for genuine CPU-active work', async () => {
  const progressEvents = []
  let probeCalls = 0

  const res = await runFreehandBash({
    command: 'sa-worker --agent claude "cargo build"',
    cwd: os.tmpdir(),
    idleTimeoutMs: 5000,
    maxTimeoutMs: 220,
    watchdogIntervalMs: 50,
    autoExtend: true,
    autoExtendRatio: 0.55,
    autoExtendStepMs: 450,
    onProgress: (ev) => {
      progressEvents.push(ev)
    },
    activityProbeImpl: async () => {
      probeCalls += 1
      return {
        alive: true,
        cpuSec: probeCalls * 1.4, // real CPU progress (+1.4s/tick)
        activeCpuSec: probeCalls * 1.4,
        procCount: 2,
        rawProcCount: 15,
        activeWorkCount: 3,
        residentMcpCount: 12,
        idleSleepCount: 0,
        idleOnlyTree: false,
        latestMtimeMs: 0
      }
    },
    spawnImpl: createMockSpawn((child) => {
      // Finishes at 330ms (> initial maxTimeoutMs=220ms), proving auto-extension kept it alive
      setTimeout(() => {
        child.stdout.emit('data', 'cargo build finished cleanly\n')
        child.emit('close', 0)
      }, 330)
    })
  })

  assert.equal(res.ok, true)
  assert.equal(res.output, 'cargo build finished cleanly')
  assert.equal(res.idlePollingDetected, false)
  assert.ok(res.autoExtensions >= 1, `expected >= 1 auto-extension for active work, got ${res.autoExtensions}`)
  assert.ok(progressEvents.every((e) => e.idlePollingDetected === false))
})

test('v12.3 runFreehandBash resets idlePollingStreak and restores auto-extension when real active work resumes', async () => {
  const progressEvents = []
  let extenderRef = null
  let probeCalls = 0
  let suppressedDuringIdle = null
  let allowedAfterResume = null

  const res = await runFreehandBash({
    command: 'sa-worker --agent claude "wait then build"',
    cwd: os.tmpdir(),
    idleTimeoutMs: 5000,
    maxTimeoutMs: 600,
    watchdogIntervalMs: 50,
    registerExtender: (ext) => {
      extenderRef = ext
    },
    onProgress: (ev) => {
      progressEvents.push(ev)
    },
    activityProbeImpl: async () => {
      probeCalls += 1
      // Ticks 1-3: sustained idle polling (sleep + 12 MCPs, tiny CPU delta)
      if (probeCalls <= 3) {
        return {
          alive: true,
          cpuSec: 1.0 + probeCalls * 0.05,
          activeCpuSec: 1.0 + probeCalls * 0.05,
          procCount: 1,
          rawProcCount: 20,
          activeWorkCount: 2,
          residentMcpCount: 12,
          idleSleepCount: 6,
          idleOnlyTree: true,
          latestMtimeMs: 0
        }
      }
      // Ticks 4+: real build/test work resumes with genuine CPU delta (+1.6s/tick)
      return {
        alive: true,
        cpuSec: 1.15 + (probeCalls - 3) * 1.6,
        activeCpuSec: 1.15 + (probeCalls - 3) * 1.6,
        procCount: 2,
        rawProcCount: 15,
        activeWorkCount: 3,
        residentMcpCount: 12,
        idleSleepCount: 0,
        idleOnlyTree: false,
        latestMtimeMs: 0
      }
    },
    spawnImpl: createMockSpawn((child) => {
      // During idle polling (~135ms, after 2 ticks): auto-extension must be blocked
      const t1 = setTimeout(() => {
        suppressedDuringIdle = extenderRef?.extend(900)
      }, 135)
      // After genuine work resumes (~270ms, after tick 4+): auto-extension must succeed again
      const t2 = setTimeout(() => {
        allowedAfterResume = extenderRef?.extend(900)
        child.stdout.emit('data', 'resumed-work-done\n')
        child.emit('close', 0)
      }, 280)
      child.on('close', () => {
        clearTimeout(t1)
        clearTimeout(t2)
      })
    })
  })

  assert.equal(res.ok, true)
  assert.equal(res.output, 'resumed-work-done')
  assert.equal(res.idlePollingDetected, false)

  assert.ok(suppressedDuringIdle, 'expected extend call during idle polling')
  assert.equal(suppressedDuringIdle.ok, false)
  assert.equal(suppressedDuringIdle.suppressed, true)

  assert.ok(allowedAfterResume, 'expected extend call after genuine work resumed')
  assert.equal(allowedAfterResume.ok, true)
  assert.ok(allowedAfterResume.maxSec >= 900)

  // Verify observed progress transitioned false -> true -> false
  const flags = progressEvents.map((e) => e.idlePollingDetected)
  const firstTrue = flags.indexOf(true)
  const lastFalse = flags.lastIndexOf(false)
  assert.ok(firstTrue >= 0, 'expected idlePollingDetected to turn true during idle phase')
  assert.ok(lastFalse > firstTrue, 'expected idlePollingDetected to reset back to false after work resumed')
})

test('v12.3 runFreehandBash distinguishes silent resident-MCP hang from active LLM stdout streaming when idleSleepCount is 0', async () => {
  // Case A: resident MCPs only + zero stdout growth + negligible CPU -> idlePollingDetected = true
  let silentCalls = 0
  let silentExtender = null
  let silentExtResult = null
  const silentRes = await runFreehandBash({
    command: 'sa-worker --agent claude "silent mcp hang"',
    cwd: os.tmpdir(),
    idleTimeoutMs: 5000,
    maxTimeoutMs: 260,
    watchdogIntervalMs: 50,
    autoExtend: true,
    autoExtendRatio: 0.55,
    autoExtendStepMs: 500,
    registerExtender: (ext) => {
      silentExtender = ext
    },
    activityProbeImpl: async () => {
      silentCalls += 1
      return {
        alive: true,
        cpuSec: 0.5 + silentCalls * 0.02,
        activeCpuSec: 0.5 + silentCalls * 0.02,
        procCount: 1,
        rawProcCount: 14,
        activeWorkCount: 2,
        residentMcpCount: 12,
        idleSleepCount: 0,
        idleOnlyTree: true,
        latestMtimeMs: 0
      }
    },
    spawnImpl: createMockSpawn((child) => {
      const t = setTimeout(() => {
        silentExtResult = silentExtender?.extend(900)
      }, 150)
      child.on('close', () => clearTimeout(t))
    })
  })
  assert.equal(silentRes.ok, false)
  assert.equal(silentRes.idlePollingDetected, true)
  assert.equal(silentRes.autoExtensions, 0)
  assert.equal(silentExtResult?.ok, false)
  assert.equal(silentExtResult?.suppressed, true)

  // Case B: resident MCPs + active LLM stdout streaming (no sleep) -> NOT flagged as idle polling
  let streamCalls = 0
  const streamFlags = []
  const streamRes = await runFreehandBash({
    command: 'sa-worker --agent claude "streaming llm"',
    cwd: os.tmpdir(),
    idleTimeoutMs: 5000,
    maxTimeoutMs: 1000,
    watchdogIntervalMs: 50,
    onProgress: (ev) => {
      streamFlags.push(ev.idlePollingDetected)
    },
    activityProbeImpl: async () => {
      streamCalls += 1
      return {
        alive: true,
        cpuSec: 0.5 + streamCalls * 0.03,
        activeCpuSec: 0.5 + streamCalls * 0.03,
        procCount: 1,
        rawProcCount: 14,
        activeWorkCount: 2,
        residentMcpCount: 12,
        idleSleepCount: 0,
        idleOnlyTree: true,
        latestMtimeMs: 0
      }
    },
    spawnImpl: createMockSpawn((child) => {
      const tokenTick = setInterval(() => {
        child.stdout.emit('data', 'streaming llm delta token...\n')
      }, 30)
      const done = setTimeout(() => {
        clearInterval(tokenTick)
        child.emit('close', 0)
      }, 220)
      child.on('close', () => {
        clearInterval(tokenTick)
        clearTimeout(done)
      })
    })
  })
  assert.equal(streamRes.ok, true)
  assert.equal(streamRes.idlePollingDetected, false)
  assert.ok(streamFlags.every((f) => f === false))
})

test('v12.3 runFreehandBash recovers from idlePollingDetected when resident-MCP-only tree resumes continuous stdout streaming (P2-1)', async () => {
  const progressEvents = []
  let extenderRef = null
  let probeCalls = 0
  let suppressedDuringSilent = null
  let allowedAfterRecovery = null

  const res = await runFreehandBash({
    command: 'sa-worker --agent claude "long thinking then streaming"',
    cwd: os.tmpdir(),
    idleTimeoutMs: 5000,
    maxTimeoutMs: 360,
    watchdogIntervalMs: 50,
    autoExtend: true,
    autoExtendRatio: 0.65,
    autoExtendStepMs: 600,
    registerExtender: (ext) => {
      extenderRef = ext
    },
    onProgress: (ev) => {
      progressEvents.push(ev)
    },
    activityProbeImpl: async () => {
      probeCalls += 1
      return {
        alive: true,
        cpuSec: 0.5 + probeCalls * 0.02, // tiny CPU delta (< 0.05 and < 0.5)
        activeCpuSec: 0.5 + probeCalls * 0.02,
        procCount: 1,
        rawProcCount: 14,
        activeWorkCount: 2,
        residentMcpCount: 12,
        idleSleepCount: 0,
        idleOnlyTree: true,
        latestMtimeMs: 0 // no filesystem changes
      }
    },
    spawnImpl: createMockSpawn((child) => {
      let tokenTick = null
      // Phase 1 (0..145ms): silent thinking -> triggers idlePollingDetected = true after >= 2 ticks
      const checkSuppressed = setTimeout(() => {
        suppressedDuringSilent = extenderRef?.extend(900)
      }, 135)
      // Phase 2 (145ms+): continuous stdout streaming -> clears latch after >= 2 consecutive ticks
      const startStreaming = setTimeout(() => {
        let seq = 1
        child.stdout.emit('data', `stream-token-${seq}: synthesizing report...\n`)
        tokenTick = setInterval(() => {
          seq += 1
          child.stdout.emit('data', `stream-token-${seq}: synthesizing report...\n`)
        }, 30)
      }, 145)
      // Phase 3 (430ms, past initial maxTimeoutMs=360ms -> proves auto-extension re-enabled!)
      const finishAfterAutoExtend = setTimeout(() => {
        allowedAfterRecovery = extenderRef?.extend(900)
        child.stdout.emit('data', 'stream-complete\n')
        child.emit('close', 0)
      }, 430)
      child.on('close', () => {
        clearTimeout(checkSuppressed)
        clearTimeout(startStreaming)
        clearTimeout(finishAfterAutoExtend)
        if (tokenTick) clearInterval(tokenTick)
      })
    })
  })

  assert.equal(res.ok, true, `expected recovered streaming run to succeed, got error=${res.error}`)
  assert.equal(res.idlePollingDetected, false)
  assert.ok(res.autoExtensions >= 1, `expected auto-extension to re-enable after stream recovery, got ${res.autoExtensions}`)

  // During initial silent phase, manual/scheduler extend was suppressed
  assert.ok(suppressedDuringSilent, 'expected extend call during silent phase')
  assert.equal(suppressedDuringSilent.ok, false)
  assert.equal(suppressedDuringSilent.suppressed, true)
  assert.equal(suppressedDuringSilent.reason, 'idle_polling_detected')

  // After streaming recovery, extend succeeds again
  assert.ok(allowedAfterRecovery, 'expected extend call after streaming recovery')
  assert.equal(allowedAfterRecovery.ok, true)

  // Verify lifecycle transition: silent (idlePollingDetected=true) -> streaming -> recovered (idlePollingDetected=false)
  const flags = progressEvents.map((e) => e.idlePollingDetected)
  const firstTrue = flags.indexOf(true)
  const lastFalse = flags.lastIndexOf(false)
  assert.ok(firstTrue >= 0, 'expected idlePollingDetected to turn true during silent phase')
  assert.ok(lastFalse > firstTrue, 'expected idlePollingDetected to clear back to false after consecutive streaming ticks')

  // Verify recovery progress notice was emitted
  assert.ok(
    progressEvents.some((e) => /检测到有效流式输出恢复，恢复自动顺延/.test(String(e.tail || ''))),
    'expected watchdog stream recovery progress notice'
  )
})

test('v12.3 probeProcessGroupActivity returns complete breakdown on live POSIX process', async () => {
  if (process.platform === 'win32') return
  const snap = await probeProcessGroupActivity(process.pid)
  assert.equal(snap.alive, true)
  assert.ok(snap.procCount >= 1)
  assert.ok(snap.rawProcCount >= 1)
  assert.ok(snap.activeWorkCount >= 1)
  assert.equal(typeof snap.residentMcpCount, 'number')
  assert.equal(typeof snap.idleSleepCount, 'number')
  assert.equal(typeof snap.idleOnlyTree, 'boolean')
  assert.equal(typeof snap.latestMtimeMs, 'number')
})

test('v12.3 evaluateJobLiveness suppresses auto-extension and labels idle polling when pill.idlePollingDetected is true', async () => {
  const { evaluateJobLiveness } = await import('../worker/orchestrator/scheduler.mjs')
  let extendCalls = 0
  const startedAt = Date.now() - 1500_000 // > 72% of 1800s maxSec
  const pill = {
    maxSec: 1800,
    procCount: 2,
    cpuSec: 12.5,
    output: 'tick',
    progressTail: '[ 23%]',
    idlePollingDetected: true
  }
  const job = {
    startedAt,
    pill,
    extender: {
      extend: () => {
        extendCalls += 1
        return { ok: true, maxSec: 2700, addedSec: 900 }
      }
    }
  }
  const tracker = { lastCpuSec: 12.0, lastOutSig: 'prev', lastScratchBytes: 0, lastScratchMtimeMs: 0, lastAutoExtendAt: 0 }
  const res = evaluateJobLiveness({
    job,
    tracker,
    nowMs: Date.now(),
    scratchProbeFn: () => ({ totalBytes: 0, maxMtimeMs: 0 })
  })
  assert.equal(res.autoExtended, false)
  assert.equal(extendCalls, 0)
  assert.equal(pill.maxSec, 1800)
  assert.equal(pill.livenessLabel, '空等轮询（已停顺延）')
})
