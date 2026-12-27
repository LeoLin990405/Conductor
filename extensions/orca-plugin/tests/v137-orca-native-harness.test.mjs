/**
 * tests/v137-orca-native-harness.test.mjs
 *
 * Verifies Conductor v13.7.0 Hybrid Orca-Native Harness + Direct-CLI Subagent Architecture:
 *   1. All 11 Orca 1.4.322 native-harness agents declare `orcaNativeHarness: true` + transport;
 *      terminal-only `glm-53` (`zcode`) & `minimax-m3` (`mcode`) declare `orcaNativeHarness: false`
 *      and remain on direct headless CLI with `supportsSubagents: true`.
 *   2. `ensurePiNativeSubagentExtension` idempotently syncs `conductor-subagent.mjs` and refuses symlinks.
 *   3. `runOrcaNativeHarnessWorker` executes full launch -> send -> wait (with poll progress) -> read lifecycle,
 *      enforces `--effort` requires `--model`, injects read-only guard on `plan` mode, and returns
 *      `{ fallbackToDirect: true }` cleanly on unregistered worktrees / disabled agents / terminal fallback.
 *   4. `runHeadlessWorker` uses Orca native harness when eligible, transparently falls back to direct CLI
 *      on `{ fallbackToDirect: true }`, and fails closed when `executionBackend: 'orca'`.
 *   5. `sa-worker --dry-run` exposes `orcaNativeHarness`, `orcaNativeTransport`, and `--backend` validation.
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
  VENDOR_CAPABILITY_PROFILES,
  buildOrcaLaunchArgs,
  ensurePiNativeSubagentExtension,
  extractLaunchedChatSession,
  parseOrcaAgentReadEntries,
  resolveOrcaNativeHarnessEligibility,
  resolveOrcaWorktreeSelectorForCwd,
  runHeadlessWorker,
  runOrcaNativeHarnessWorker
} from '../worker/runtime/index.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '..', 'bin', 'sa-worker')

function makeMockChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 77777
  child.kill = () => queueMicrotask(() => child.emit('close', 143))
  return child
}

test('v13.7: capability profiles accurately partition Orca native-harness agents vs direct-CLI fallback agents', () => {
  const nativeAgents = [
    'claude',
    'codex',
    'step-5',
    'doubao-21',
    'dsh',
    'antigravity',
    'qwen-code',
    'mimo-code',
    'grok',
    'kimi-k31',
    'local-qwen'
  ]
  for (const id of nativeAgents) {
    const prof = VENDOR_CAPABILITY_PROFILES[id]
    assert.equal(prof.orcaNativeHarness, true, `${id} should have orcaNativeHarness=true`)
    assert.ok(prof.orcaNativeTransport && prof.orcaNativeTransport !== 'terminal-only', `${id} transport`)
    assert.equal(prof.supportsSubagents, true, `${id} must support subagents`)
    const elig = resolveOrcaNativeHarnessEligibility({ agent: { id, orcaAgent: prof.orcaAgent } })
    assert.equal(elig.eligible, true, `${id} should be eligible in auto mode`)
  }

  for (const fallbackId of ['glm-53', 'minimax-m3']) {
    const prof = VENDOR_CAPABILITY_PROFILES[fallbackId]
    assert.equal(prof.orcaNativeHarness, false, `${fallbackId} is terminal-only in Orca 1.4.322`)
    assert.equal(prof.orcaNativeTransport, 'terminal-only')
    assert.equal(prof.supportsSubagents, true, `${fallbackId} still enables subagents via direct CLI`)
    const elig = resolveOrcaNativeHarnessEligibility({ agent: { id: fallbackId, orcaAgent: prof.orcaAgent } })
    assert.equal(elig.eligible, false)
    assert.match(elig.reason, /no_orca_native_harness/)
  }

  // Strict MCP config forces direct CLI even for claude
  const mcpElig = resolveOrcaNativeHarnessEligibility({
    agent: { id: 'claude', orcaAgent: 'claude' },
    mcpConfigPath: '/tmp/worker-mcp.json'
  })
  assert.equal(mcpElig.eligible, false)
  assert.equal(mcpElig.reason, 'strict_mcp_config_requires_direct_cli')

  // Explicit direct backend forces direct CLI
  const directElig = resolveOrcaNativeHarnessEligibility({
    agent: { id: 'step-5', orcaAgent: 'pi' },
    executionBackend: 'direct'
  })
  assert.equal(directElig.eligible, false)
  assert.equal(directElig.reason, 'backend_direct_forced')
})

test('v13.7: ensurePiNativeSubagentExtension syncs idempotently and refuses symlinks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ext-sync-'))
  try {
    const first = ensurePiNativeSubagentExtension({ extensionsDir: tmpDir })
    assert.equal(first.ok, true)
    assert.equal(first.synced, true)
    assert.equal(path.basename(first.targetPath), 'conductor-subagent.js')
    assert.equal(fs.existsSync(first.targetPath), true)

    const second = ensurePiNativeSubagentExtension({ extensionsDir: tmpDir })
    assert.equal(second.ok, true)
    assert.equal(second.synced, false)
    assert.equal(second.upToDate, true)

    // Symlink target must be refused fail-closed
    fs.unlinkSync(first.targetPath)
    const decoy = path.join(tmpDir, 'decoy.mjs')
    fs.writeFileSync(decoy, '// decoy', 'utf8')
    fs.symlinkSync(decoy, first.targetPath)
    const symRes = ensurePiNativeSubagentExtension({ extensionsDir: tmpDir })
    assert.equal(symRes.ok, false)
    assert.equal(symRes.reason, 'refused_symlink')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v13.7: buildOrcaLaunchArgs enforces --effort requires --model and normalizes pi/omp/claude models', () => {
  const noModel = buildOrcaLaunchArgs({ orcaAgent: 'pi', worktreeSelector: 'id:r::/p', effort: 'high' })
  assert.equal(noModel.args.includes('--model'), false)
  assert.equal(noModel.args.includes('--effort'), false, '--effort must be omitted when --model is absent')

  const piWithModel = buildOrcaLaunchArgs({
    orcaAgent: 'pi',
    worktreeSelector: 'id:r::/p',
    model: 'step-5',
    effort: 'ultra'
  })
  assert.equal(piWithModel.resolvedModel, 'stepfun/step-5')
  assert.ok(piWithModel.args.includes('--model') && piWithModel.args.includes('stepfun/step-5'))
  assert.ok(piWithModel.args.includes('--effort') && piWithModel.args.includes('max'))

  const ompWithModel = buildOrcaLaunchArgs({
    orcaAgent: 'omp',
    worktreeSelector: 'id:r::/p',
    model: 'doubao-seed-2.1-pro',
    effort: 'medium'
  })
  assert.equal(ompWithModel.resolvedModel, 'doubao/doubao-seed-2.1-pro')
})

test('v13.7: runOrcaNativeHarnessWorker completes full launch -> send -> wait -> read lifecycle with live polling & pi sync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-native-e2e-'))
  const piExtDir = path.join(tmpDir, 'pi-ext')
  const repoDir = path.join(tmpDir, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })

  try {
    const calls = []
    let waitAttempt = 0
    const mockExec = async (_bin, args) => {
      calls.push(args)
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'worktree list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { worktrees: [{ id: `repo1::${repoDir}`, path: repoDir }] }
          }),
          stderr: ''
        }
      }
      if (sub === 'agent launch') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { outcome: { kind: 'chat', orcaSessionId: '11111111-2222-3333-4444-555555555555' } }
          }),
          stderr: ''
        }
      }
      if (sub === 'agent send') {
        assert.match(args[3], /只读规划模式/)
        return {
          stdout: JSON.stringify({ ok: true, result: { requestId: 'req-abc-123' } }),
          stderr: ''
        }
      }
      if (sub === 'agent wait') {
        waitAttempt += 1
        if (waitAttempt === 1) {
          const err = new Error('wait slice timed out')
          err.code = 2
          err.stdout = JSON.stringify({ ok: true, result: { status: 'timed_out' } })
          throw err
        }
        return {
          stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }),
          stderr: ''
        }
      }
      if (sub === 'agent read') {
        if (waitAttempt === 1) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: 'working',
                entries: [{ kind: 'tool', name: 'subagent', state: 'running' }]
              }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              entries: [
                { kind: 'tool', name: 'subagent', state: 'completed' },
                { kind: 'message', role: 'assistant', text: 'Parallel subagents finished cleanly.' }
              ]
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected orca args: ${args.join(' ')}`)
    }

    const progressLines = []
    const res = await runOrcaNativeHarnessWorker({
      agent: { id: 'step-5', orcaAgent: 'pi', vendor: 'stepfun' },
      prompt: 'Inspect architecture with parallel subagents',
      cwd: repoDir,
      mode: 'plan',
      effort: 'high',
      model: 'stepfun/step-5',
      maxSubagents: 3,
      execFileImpl: mockExec,
      piExtensionsDir: piExtDir,
      onProgress: ({ tail }) => progressLines.push(tail)
    })

    assert.equal(res.ok, true)
    assert.equal(res.harness, 'orca-native-chat')
    assert.equal(res.orcaSessionId, 'orca_session_id:11111111-2222-3333-4444-555555555555')
    assert.equal(res.output, 'Parallel subagents finished cleanly.')
    assert.equal(fs.existsSync(path.join(piExtDir, 'conductor-subagent.js')), true)
    assert.ok(progressLines.some((l) => l.includes('jsonl-rpc')))
    assert.ok(progressLines.some((l) => l.includes('调用工具 subagent')))
    assert.equal(calls.filter((c) => c[0] === 'agent' && c[1] === 'wait').length, 2)

    // Unregistered worktree -> clean fallbackToDirect
    const unregRes = await runOrcaNativeHarnessWorker({
      agent: { id: 'step-5', orcaAgent: 'pi', vendor: 'stepfun' },
      prompt: 'test',
      cwd: path.join(tmpDir, 'unregistered-wt'),
      execFileImpl: mockExec
    })
    assert.equal(unregRes.fallbackToDirect, true)
    assert.equal(unregRes.fallbackReason, 'worktree_not_registered_in_orca')

    // Helper parsers sanity
    assert.equal(extractLaunchedChatSession({ result: { outcome: { kind: 'terminal', orcaSessionId: 'x' } } }).ok, false)
    const parsed = parseOrcaAgentReadEntries({
      result: { state: 'done', entries: [{ kind: 'message', role: 'assistant', text: 'Final answer' }] }
    })
    assert.equal(parsed.lastAssistantText, 'Final answer')

    const sel = await resolveOrcaWorktreeSelectorForCwd(repoDir, {
      worktrees: [{ id: `repo1::${repoDir}`, path: repoDir }]
    })
    assert.equal(sel, `id:repo1::${repoDir}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v13.7: runHeadlessWorker routes native harness, transparently falls back to direct CLI, and sa-worker --dry-run reports harness', async () => {
  // 1. Native runner returns success -> runHeadlessWorker returns it directly without spawning CLI
  let spawned = false
  const nativeOk = await runHeadlessWorker({
    agent: { id: 'doubao-21', orcaAgent: 'omp', vendor: 'bytedance' },
    prompt: 'check',
    cwd: os.tmpdir(),
    executionBackend: 'auto',
    orcaNativeRunner: async () => ({
      ok: true,
      exitCode: 0,
      output: 'From Orca ACP',
      error: null,
      elapsedMs: 12,
      harness: 'orca-native-chat'
    }),
    spawnImpl: () => {
      spawned = true
      return makeMockChild()
    }
  })
  assert.equal(nativeOk.ok, true)
  assert.equal(nativeOk.harness, 'orca-native-chat')
  assert.equal(spawned, false)

  // 2. Native runner signals fallbackToDirect -> transparently falls back to direct CLI
  const fallbackOk = await runHeadlessWorker({
    agent: { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    prompt: 'check',
    cwd: os.tmpdir(),
    executionBackend: 'auto',
    orcaNativeRunner: async () => ({ fallbackToDirect: true, fallbackReason: 'no_orca_native_harness:terminal-only' }),
    spawnImpl: () => {
      spawned = true
      const child = makeMockChild()
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'result', result: 'From direct zcode CLI' })}\n`)
        child.emit('close', 0)
      })
      return child
    }
  })
  assert.equal(fallbackOk.ok, true)
  assert.equal(spawned, true)
  assert.equal(fallbackOk.output, 'From direct zcode CLI')

  // 3. Forced executionBackend='orca' fails closed when native harness unavailable
  const strictFail = await runHeadlessWorker({
    agent: { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu' },
    prompt: 'check',
    cwd: os.tmpdir(),
    executionBackend: 'orca',
    orcaNativeRunner: async () => ({ fallbackToDirect: true, fallbackReason: 'no_orca_native_harness:terminal-only' })
  })
  assert.equal(strictFail.ok, false)
  assert.match(strictFail.error, /Orca 原生 Harness 不可用/)

  // 4. sa-worker --dry-run reports orcaNativeHarness=true for step-5 & false for glm-53
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v137-dry-'))
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  try {
    fs.writeFileSync(
      rosterFile,
      JSON.stringify([
        { id: 'step-5', label: 'Step-5', vendor: 'stepfun', kind: 'native', orcaAgent: 'pi', model: 'stepfun/step-5', available: true, depleted: false, remainingPct: 95, roles: ['research'], score: 95 },
        { id: 'glm-53', label: 'GLM', vendor: 'zhipu', kind: 'native', orcaAgent: 'zcode', model: null, available: true, depleted: false, remainingPct: 95, roles: ['research'], score: 95 }
      ]),
      'utf8'
    )
    fs.writeFileSync(policyFile, JSON.stringify({ disabledVendors: [], quotaHardStopPct: 95 }), 'utf8')
    const baseEnv = { ...process.env, SA_ROSTER_JSON: rosterFile, SA_ROUTING_POLICY: policyFile }

    const stepDryDefault = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--dry-run', '--agent', 'step-5', '--role', 'research', '--effort', 'high', '--cwd', tmpDir, 'scan'],
      { env: baseEnv, cwd: tmpDir }
    )
    const stepDefaultJson = JSON.parse(stepDryDefault.stdout)
    assert.equal(stepDefaultJson.orcaNativeHarness, false, 'default backend must be silent direct-cli to avoid Orca popup tabs')
    assert.equal(stepDefaultJson.orcaNativeTransport, 'direct-cli')

    const stepDry = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--dry-run', '--backend', 'orca', '--agent', 'step-5', '--role', 'research', '--effort', 'high', '--cwd', tmpDir, 'scan'],
      { env: baseEnv, cwd: tmpDir }
    )
    const stepJson = JSON.parse(stepDry.stdout)
    assert.equal(stepJson.orcaNativeHarness, true)
    assert.equal(stepJson.orcaNativeTransport, 'jsonl-rpc')

    const glmDry = await execFileAsync(
      process.execPath,
      [SA_WORKER_BIN, '--dry-run', '--backend', 'orca', '--agent', 'glm-53', '--role', 'research', '--effort', 'high', '--cwd', tmpDir, 'scan'],
      { env: baseEnv, cwd: tmpDir }
    )
    const glmJson = JSON.parse(glmDry.stdout)
    assert.equal(glmJson.orcaNativeHarness, false)
    assert.equal(glmJson.orcaNativeTransport, 'terminal-only')
    assert.equal(glmJson.subagentBudget.maxSubagents, 3)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
