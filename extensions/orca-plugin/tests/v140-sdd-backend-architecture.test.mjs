/**
 * tests/v140-sdd-backend-architecture.test.mjs
 *
 * Permanent machine-enforced SDD Architecture Contract Guard for `SPEC-v140-backend-sdd-architecture.md`.
 *
 * Enforces INV-SDD-1..6 across the entire Conductor backend (`extensions/orca-plugin/worker/**`):
 *   - INV-SDD-1: Zero oversized files (> 1500 LOC) anywhere under `worker/` + core orchestrator <= 1400 LOC
 *   - INV-SDD-2: Zero duplicate function blocks across `worker/`
 *   - INV-SDD-3: Zero intra-domain circular imports in ALL 5 domains (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`)
 *   - INV-SDD-4: `pi-subagent-ext.mjs` remains 100% standalone (`node:*` imports only) so `~/.pi/agent/extensions/conductor-subagent.js` never breaks
 *   - INV-SDD-5: Full-backend `auditRepoEntropy` score >= 88/100 (up from v13.8 baseline 78/100)
 *   - INV-SDD-6: Canonical SDD spec & all extracted domain modules exist and export cleanly through `worker/index.mjs`
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../worker/index.mjs'
import { auditRepoEntropy } from '../worker/verification/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')
const WORKER_ROOT = path.join(PLUGIN_ROOT, 'worker')
const SPEC_PATH = path.join(PLUGIN_ROOT, 'docs', 'specs', 'SPEC-v140-backend-sdd-architecture.md')

const DOMAINS = ['runtime', 'decision', 'knowledge', 'verification', 'orchestrator']
const IMPORT_SPEC_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g

function listRelativeImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8')
  const specs = []
  for (const m of src.matchAll(IMPORT_SPEC_RE)) {
    specs.push(m[1])
  }
  return specs
}

function findIntraDomainCycles(domainDir) {
  const files = fs.readdirSync(domainDir).filter((f) => f.endsWith('.mjs'))
  const fileSet = new Set(files)
  const adj = new Map()
  for (const f of files) {
    const deps = []
    for (const spec of listRelativeImports(path.join(domainDir, f))) {
      if (!spec.startsWith('./')) continue
      const target = spec.slice(2)
      if (fileSet.has(target)) deps.push(target)
    }
    adj.set(f, deps)
  }

  const cycles = []
  const state = new Map() // 0/undef=unvisited, 1=visiting, 2=visited
  const stack = []
  const dfs = (node) => {
    state.set(node, 1)
    stack.push(node)
    for (const next of adj.get(node) || []) {
      const st = state.get(next) || 0
      if (st === 1) {
        const idx = stack.indexOf(next)
        cycles.push([...stack.slice(idx), next].join(' -> '))
      } else if (st === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }
  for (const f of files) {
    if (!state.get(f)) dfs(f)
  }
  return cycles
}

test('INV-SDD-1 & INV-SDD-2 & INV-SDD-5: full backend has 0 oversized files, 0 duplicate blocks, and entropy score >= 88', () => {
  const audit = auditRepoEntropy({
    cwd: REPO_ROOT,
    scanDirs: ['extensions/orca-plugin/worker'],
    maxFileLines: 1500
  })

  assert.equal(
    audit.summary.oversizedFiles,
    0,
    `Expected 0 oversized files (>1500 LOC), found: ${JSON.stringify(
      audit.findings.filter((f) => f.kind === 'oversized_file')
    )}`
  )
  assert.equal(
    audit.summary.duplicateBlocks,
    0,
    `Expected 0 duplicate blocks, found: ${JSON.stringify(
      audit.findings.filter((f) => f.kind === 'duplicate_function' || f.kind === 'duplicate_block')
    )}`
  )
  assert.equal(audit.summary.commentedCodeBlocks, 0)
  assert.ok(audit.score >= 88, `Expected sa-entropy score >= 88 (v13.8 baseline 78), got ${audit.score}`)

  // Hard 1400-line ceiling on core orchestrator files
  for (const coreFile of [
    'supervisor-chat.mjs',
    'turn-executor.mjs',
    'turn-step-dispatcher.mjs',
    'scheduler.mjs'
  ]) {
    const lines = fs
      .readFileSync(path.join(WORKER_ROOT, 'orchestrator', coreFile), 'utf8')
      .split(/\r?\n/).length
    assert.ok(lines <= 1400, `${coreFile} exceeded 1400-line ceiling (${lines} lines)`)
  }
})

test('INV-SDD-3: zero intra-domain circular imports across all 5 backend domains', () => {
  for (const domain of DOMAINS) {
    const cycles = findIntraDomainCycles(path.join(WORKER_ROOT, domain))
    assert.deepEqual(cycles, [], `Circular imports detected in worker/${domain}/:\n${cycles.join('\n')}`)
  }
})

test('INV-SDD-4: pi-subagent-ext.mjs remains 100% standalone (node:* imports only)', () => {
  const extPath = path.join(WORKER_ROOT, 'runtime', 'pi-subagent-ext.mjs')
  const imports = listRelativeImports(extPath)
  assert.ok(imports.length > 0)
  for (const spec of imports) {
    assert.ok(
      spec.startsWith('node:'),
      `pi-subagent-ext.mjs must only import node:* built-ins (standalone copy for ~/.pi/agent/extensions/), found: ${spec}`
    )
  }
})

test('INV-SDD-6: canonical SPEC-v140 and all extracted SDD modules exist and preserve barrel contracts', () => {
  assert.equal(fs.existsSync(SPEC_PATH), true, 'SPEC-v140-backend-sdd-architecture.md must exist')

  const expectedExtractedModules = [
    'runtime/model-identity-prober.mjs',
    'runtime/vendor-capability-matrix.mjs',
    'runtime/process-group.mjs',
    'runtime/orca-native-harness.mjs',
    'runtime/pi-subagent-ext.mjs',
    'knowledge/memfw-cli-adapter.mjs',
    'knowledge/skill-hub-materializer.mjs',
    'knowledge/memory-proposal-store.mjs',
    'verification/skill-regression-gate.mjs',
    'verification/js-static-scanner.mjs',
    'orchestrator/freehand-action-parser.mjs',
    'orchestrator/sa-worker-command-parser.mjs',
    'orchestrator/shell-command-guard.mjs',
    'orchestrator/advisor-consultation.mjs',
    'orchestrator/goal-autopilot.mjs'
  ]
  for (const rel of expectedExtractedModules) {
    assert.equal(fs.existsSync(path.join(WORKER_ROOT, rel)), true, `missing SDD module: worker/${rel}`)
  }

  // Spot-check key public APIs remain accessible through unified domain barrels
  assert.equal(typeof backend.runtime.buildHeadlessCommandSpec, 'function')
  assert.equal(typeof backend.runtime.resolveProfile, 'function')
  assert.equal(typeof backend.runtime.resolveEffectiveModelLabel, 'function')
  assert.equal(typeof backend.runtime.runOrcaNativeHarnessWorker, 'function')
  assert.equal(typeof backend.runtime.ensurePiNativeSubagentExtension, 'function')
  assert.equal(typeof backend.runtime.terminateProcessGroup, 'function')
  assert.equal(typeof backend.knowledge.recallHydratedMemories, 'function')
  assert.equal(typeof backend.knowledge.buildSkillHubDispatchContext, 'function')
  assert.equal(typeof backend.knowledge.commitMemoryProposal, 'function')
  assert.equal(typeof backend.verification.auditRepoEntropy, 'function')
  assert.equal(typeof backend.verification.evaluateSkillRegressionGate, 'function')
  assert.equal(typeof backend.orchestrator.parseFreehandActions, 'function')
  assert.equal(typeof backend.orchestrator.parseSaWorkerCommandSpec, 'function')
  assert.equal(typeof backend.orchestrator.validateDispatcherCommand, 'function')
  assert.equal(typeof backend.orchestrator.consultAdvisor, 'function')
  assert.equal(typeof backend.orchestrator.evaluateGoalStopGuard, 'function')
})
