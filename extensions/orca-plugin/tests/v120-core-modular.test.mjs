/**
 * tests/v120-core-modular.test.mjs — Conductor v12.0 Wave 3 Core Modularity & Parity Guard
 *
 * Verifies:
 *   1. Line-count regression guards:
 *        - `worker/main.mjs` <= 600
 *        - `worker/orchestrator/super-agent.mjs` <= 1500
 *        - `worker/runtime/cli-runner.mjs` <= 1600
 *   2. 100% export preservation & referential identity across `main.mjs`, `super-agent.mjs`,
 *      `cli-runner.mjs`, and their extracted domain modules + domain barrels.
 *   3. Zero circular imports among the Wave 3 modularized files.
 *   4. `createPanelPostCoalescer` coalescing, `postImmediate` fast-path, and `dispose()` hygiene.
 *   5. Shared-module byte-identical parity for `workbench-opener.mjs` across
 *      `extensions/orca-toolkit` and `extensions/orca-workspace-views` (`scripts/check-shared-modules.mjs`).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { checkSharedModules, SHARED_MODULE_PAIRS } from '../../../scripts/check-shared-modules.mjs'
import * as mainMod from '../worker/main.mjs'
import * as orchestratorBarrel from '../worker/orchestrator/index.mjs'
import * as controlHandlers from '../worker/orchestrator/control-handlers.mjs'
import * as rosterQuota from '../worker/orchestrator/roster-quota.mjs'
import * as rpcRegistry from '../worker/orchestrator/rpc-registry.mjs'
import * as superAgentMod from '../worker/orchestrator/super-agent.mjs'
import * as workspaceSync from '../worker/orchestrator/workspace-sync.mjs'
import * as worktreeBriefs from '../worker/orchestrator/worktree-briefs.mjs'
import * as runtimeBarrel from '../worker/runtime/index.mjs'
import * as cliCommandBuilders from '../worker/runtime/cli-command-builders.mjs'
import * as cliEventParsers from '../worker/runtime/cli-event-parsers.mjs'
import * as cliRunnerMod from '../worker/runtime/cli-runner.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')
const WORKER_ROOT = path.join(PLUGIN_ROOT, 'worker')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function countLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split('\n').length
}

function collectRelativeImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8')
  const re = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g
  const out = []
  for (const m of src.matchAll(re)) {
    out.push(path.resolve(path.dirname(filePath), m[1]))
  }
  return out
}

test('v12.0 line-count regression guards for main.mjs, super-agent.mjs, and cli-runner.mjs', () => {
  const mainLines = countLines(path.join(WORKER_ROOT, 'main.mjs'))
  const superLines = countLines(path.join(WORKER_ROOT, 'orchestrator', 'super-agent.mjs'))
  const cliLines = countLines(path.join(WORKER_ROOT, 'runtime', 'cli-runner.mjs'))

  assert.ok(mainLines <= 600, `worker/main.mjs must stay <= 600 lines (got ${mainLines})`)
  assert.ok(superLines <= 1500, `worker/orchestrator/super-agent.mjs must stay <= 1500 lines (got ${superLines})`)
  assert.ok(cliLines <= 1600, `worker/runtime/cli-runner.mjs must stay <= 1600 lines (got ${cliLines})`)
})

test('v12.0 worker/main.mjs preserves all required exports with referential identity through orchestrator barrel', () => {
  assert.equal(typeof mainMod.default, 'function', 'default activate export must remain a function')
  assert.equal(mainMod.default.name, 'activate')
  assert.equal(typeof mainMod.deactivate, 'function')
  assert.equal(typeof mainMod.createWorkerRuntime, 'function')
  assert.equal(typeof mainMod.createPanelPostCoalescer, 'function')

  const reExportedFromWorkspaceSync = [
    'computeStatusBarPayload',
    'sanitizeErrorText',
    'normalizePath',
    'ensureLocalGitExclude',
    'resolveWorkbenchTarget',
    'openWorkspaceCustomEditor',
    'syncSkillHubPacks'
  ]
  for (const sym of reExportedFromWorkspaceSync) {
    assert.equal(typeof mainMod[sym], 'function', `main.mjs missing export: ${sym}`)
    assert.strictEqual(mainMod[sym], workspaceSync[sym], `main.mjs.${sym} must match workspace-sync.${sym}`)
    assert.strictEqual(orchestratorBarrel[sym], workspaceSync[sym], `orchestrator/index.mjs.${sym} must re-export workspace-sync.${sym}`)
  }

  // Barrel exposes new Wave 3 orchestrator modules
  assert.strictEqual(orchestratorBarrel.registerPanelHandlers, rpcRegistry.registerPanelHandlers)
  assert.strictEqual(orchestratorBarrel.buildControlSocketHandlers, controlHandlers.buildControlSocketHandlers)
  assert.strictEqual(orchestratorBarrel.drainHandoffInbox, controlHandlers.drainHandoffInbox)
  assert.strictEqual(orchestratorBarrel.notifyNewSupervisorAttentions, controlHandlers.notifyNewSupervisorAttentions)
  assert.strictEqual(orchestratorBarrel.refreshOrcaContext, workspaceSync.refreshOrcaContext)
})

test('v12.0 super-agent.mjs preserves all exports and referential identity with roster-quota & worktree-briefs', () => {
  const rosterSymbols = [
    'ORCA_BIN',
    'CODEXBAR_SNAPSHOT_PATH',
    'MISSIONS_STORE_PATH',
    'ROUTING_POLICY_PATH',
    'DEFAULT_ROLE_BINDINGS',
    'DEFAULT_ROLE_PROFILES',
    'VENDOR_ALIAS_MAP',
    'DEFAULT_ROUTING_POLICY',
    'SUPER_AGENT_ROSTER',
    'loadRoutingPolicy',
    'ensureRoutingPolicyFile',
    'saveRoutingPolicy',
    'normalizeCodexBarWindowLabel',
    'formatCodexBarWindows',
    'readQuotaMap',
    'probeLocalQwenReachable',
    'buildQuotaAwareRoster',
    'pickBestAgent'
  ]
  for (const sym of rosterSymbols) {
    assert.notEqual(superAgentMod[sym], undefined, `super-agent.mjs missing export: ${sym}`)
    assert.strictEqual(superAgentMod[sym], rosterQuota[sym], `super-agent.${sym} must match roster-quota.${sym}`)
    assert.strictEqual(orchestratorBarrel[sym], rosterQuota[sym], `orchestrator/index.mjs.${sym} must match roster-quota.${sym}`)
  }

  const worktreeSymbols = [
    'parseGitRemoteRepoName',
    'readGitRemoteRepoName',
    'formatWorktreeDisplayName',
    'resolveTargetWorktreeSelector',
    'buildWorktreeSetArgs',
    'captureWorktreeDiffStat'
  ]
  for (const sym of worktreeSymbols) {
    assert.equal(typeof superAgentMod[sym], 'function', `super-agent.mjs missing export: ${sym}`)
    assert.strictEqual(superAgentMod[sym], worktreeBriefs[sym], `super-agent.${sym} must match worktree-briefs.${sym}`)
    assert.strictEqual(orchestratorBarrel[sym], worktreeBriefs[sym], `orchestrator/index.mjs.${sym} must match worktree-briefs.${sym}`)
  }

  assert.equal(typeof superAgentMod.createSuperAgentManager, 'function')
  assert.equal(typeof superAgentMod.planSuperAgentMission, 'function')
  assert.equal(typeof superAgentMod.buildFallbackPlan, 'function')
})

test('v12.0 cli-runner.mjs preserves all exports and referential identity with cli-event-parsers & cli-command-builders', () => {
  const parserSymbols = [
    'stripAnsi',
    'extractProgressTail',
    'parseStructuredCliEvent',
    'extractReadableOutput',
    'extractBestCliError'
  ]
  for (const sym of parserSymbols) {
    assert.equal(typeof cliRunnerMod[sym], 'function', `cli-runner.mjs missing export: ${sym}`)
    assert.strictEqual(cliRunnerMod[sym], cliEventParsers[sym], `cli-runner.${sym} must match cli-event-parsers.${sym}`)
    assert.strictEqual(runtimeBarrel[sym], cliEventParsers[sym], `runtime/index.mjs.${sym} must match cli-event-parsers.${sym}`)
  }

  const builderSymbols = [
    'parseModelIdentity',
    'formatModelIdentity',
    'parseAcpConfigOptionsRuntimeModel',
    'parseDshRuntimeModelEvent',
    'parseDshSessionRuntimeModel',
    'readDshRuntimeModel',
    'SLASH_COMMAND_CATALOG',
    'VENDOR_CAPABILITY_PROFILES',
    'parseSlashInput',
    'resolveVendorSlashDispatch',
    'selectBestVendorForSlash',
    'buildCapabilityMatrix',
    'ROLE_EXECUTION_DEFAULTS',
    'VENDOR_TIER_MODELS',
    'resolveEffectiveModelLabel',
    'CONTEXT_PRESETS',
    'CLI_CAPABILITIES',
    'expandSlashCommandPrompt',
    'VALID_EFFORTS',
    'resolveWorkerExecutionProfile',
    'buildHeadlessCommandSpec',
    'loadDeepSeekEnvKey'
  ]
  for (const sym of builderSymbols) {
    assert.notEqual(cliRunnerMod[sym], undefined, `cli-runner.mjs missing export: ${sym}`)
    assert.strictEqual(cliRunnerMod[sym], cliCommandBuilders[sym], `cli-runner.${sym} must match cli-command-builders.${sym}`)
    assert.strictEqual(runtimeBarrel[sym], cliCommandBuilders[sym], `runtime/index.mjs.${sym} must match cli-command-builders.${sym}`)
  }

  assert.equal(typeof cliRunnerMod.runHeadlessWorker, 'function')
  assert.strictEqual(runtimeBarrel.runHeadlessWorker, cliRunnerMod.runHeadlessWorker)
})

test('v12.0 Wave 3 split modules have zero circular dependencies', () => {
  const wave3Files = [
    path.join(WORKER_ROOT, 'main.mjs'),
    path.join(WORKER_ROOT, 'orchestrator', 'rpc-registry.mjs'),
    path.join(WORKER_ROOT, 'orchestrator', 'control-handlers.mjs'),
    path.join(WORKER_ROOT, 'orchestrator', 'workspace-sync.mjs'),
    path.join(WORKER_ROOT, 'orchestrator', 'super-agent.mjs'),
    path.join(WORKER_ROOT, 'orchestrator', 'roster-quota.mjs'),
    path.join(WORKER_ROOT, 'orchestrator', 'worktree-briefs.mjs'),
    path.join(WORKER_ROOT, 'runtime', 'cli-runner.mjs'),
    path.join(WORKER_ROOT, 'runtime', 'cli-event-parsers.mjs'),
    path.join(WORKER_ROOT, 'runtime', 'cli-command-builders.mjs')
  ]
  const scopedSet = new Set(wave3Files)
  const state = new Map() // 0/undef=unvisited, 1=visiting, 2=done
  const cycles = []

  const dfs = (file, stack) => {
    state.set(file, 1)
    for (const dep of collectRelativeImports(file)) {
      if (!scopedSet.has(dep)) continue
      const st = state.get(dep)
      if (st === 1) {
        cycles.push([...stack, dep].map((p) => path.relative(WORKER_ROOT, p)).join(' -> '))
      } else if (!st) {
        dfs(dep, [...stack, dep])
      }
    }
    state.set(file, 2)
  }

  for (const f of wave3Files) {
    assert.equal(fs.existsSync(f), true, `expected Wave 3 module to exist: ${path.relative(WORKER_ROOT, f)}`)
    if (!state.get(f)) dfs(f, [f])
  }
  assert.deepEqual(cycles, [], `Circular imports detected:\n${cycles.join('\n')}`)
})

test('v12.0 createPanelPostCoalescer coalesces bursts, supports postImmediate, and cleans up on dispose', async () => {
  const delivered = []
  const coalescer = mainMod.createPanelPostCoalescer(
    (event, payload) => delivered.push({ event, payload }),
    { deltaMinGapMs: 50, updateMinGapMs: 120 }
  )
  try {
    coalescer.post('supervisor:update', { seq: 1 })
    coalescer.post('supervisor:update', { seq: 2 })
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].payload.seq, 1)
    assert.equal(coalescer.pendingCount(), 1)

    // postImmediate cancels pending trailing update and delivers immediately
    coalescer.postImmediate('supervisor:update', { seq: 3 })
    assert.equal(delivered.length, 2)
    assert.equal(delivered[1].payload.seq, 3)
    assert.equal(coalescer.pendingCount(), 0)

    // Subsequent burst coalesces and flushes trailing edge
    coalescer.post('supervisor:delta', { type: 'stream', threadId: 't1', msgId: 'm1', content: 'a' })
    coalescer.post('supervisor:delta', { type: 'stream', threadId: 't1', msgId: 'm1', content: 'b' })
    assert.equal(delivered.filter((d) => d.event === 'supervisor:delta').length, 1)
    await sleep(80)
    const deltas = delivered.filter((d) => d.event === 'supervisor:delta')
    assert.equal(deltas.length, 2)
    assert.equal(deltas[1].payload.content, 'b')
  } finally {
    coalescer.dispose()
  }
  assert.equal(coalescer.pendingCount(), 0)
})

test('v12.0 shared-module parity guard verifies live repo parity and catches drift on isolated pairs', async () => {
  // 1. Live repo parity check via API & CLI (0 duplicate mirrors after v12.8.0 workspace-views merge)
  const live = checkSharedModules({ rootDir: REPO_ROOT })
  assert.equal(live.ok, true, `Shared module parity check failed: ${live.errors.join('; ')}`)
  assert.equal(live.checkedPairs, SHARED_MODULE_PAIRS.reduce((n, p) => n + p.mirrors.length, 0))
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'extensions', 'orca-toolkit', 'worker', 'workbench-opener.mjs')),
    true,
    'canonical workbench-opener.mjs must exist inside consolidated orca-toolkit'
  )

  const { stdout } = await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-shared-modules.mjs')])
  assert.match(stdout, /^OK:/m)

  // 2. Drift detection + --sync recovery on an isolated temp workspace
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-mod-parity-'))
  try {
    const testPairs = [
      {
        id: 'workbench-opener',
        canonical: 'pkg-a/worker/workbench-opener.mjs',
        mirrors: ['pkg-b/worker/workbench-opener.mjs']
      }
    ]
    const canRel = testPairs[0].canonical
    const mirRel = testPairs[0].mirrors[0]
    fs.mkdirSync(path.dirname(path.join(tmpDir, canRel)), { recursive: true })
    fs.mkdirSync(path.dirname(path.join(tmpDir, mirRel)), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, canRel), 'export const v = 1\n', 'utf8')
    fs.writeFileSync(path.join(tmpDir, mirRel), 'export const v = 2\n', 'utf8')

    const drifted = checkSharedModules({ rootDir: tmpDir, pairs: testPairs })
    assert.equal(drifted.ok, false)
    assert.ok(drifted.errors.some((e) => /drift detected/.test(e)))

    const synced = checkSharedModules({ rootDir: tmpDir, pairs: testPairs, sync: true })
    assert.equal(synced.ok, true)
    assert.equal(
      fs.readFileSync(path.join(tmpDir, mirRel), 'utf8'),
      'export const v = 1\n'
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
