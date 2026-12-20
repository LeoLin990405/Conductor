/**
 * tests/backend-architecture.test.mjs — Conductor v10.6 Backend Domain Architecture Guard
 *
 * Enforces the unified 5-domain backend architecture permanently:
 *   1. Root `worker/` contains ONLY `main.mjs` and `index.mjs` (zero orphan root modules).
 *   2. All 5 backend domains (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`)
 *      exist with a symmetric `index.mjs` barrel and load cleanly through `worker/index.mjs`.
 *   3. Zero cross-domain deep imports (`../<other-domain>/<internal>.mjs` is forbidden;
 *      cross-domain imports must target `../<other-domain>/index.mjs`).
 *   4. Strict acyclic Domain DAG:
 *        runtime      -> []
 *        decision     -> []
 *        knowledge    -> ['decision']
 *        verification -> ['decision']
 *        orchestrator -> ['runtime', 'decision', 'knowledge']
 *   5. `worker/main.mjs` and every `bin/sa-*` CLI import exclusively via `<domain>/index.mjs` barrels.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../worker/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const WORKER_ROOT = path.join(PLUGIN_ROOT, 'worker')
const BIN_ROOT = path.join(PLUGIN_ROOT, 'bin')

const EXPECTED_DOMAINS = ['runtime', 'decision', 'knowledge', 'verification', 'orchestrator']

const ALLOWED_DOMAIN_DEPS = Object.freeze({
  runtime: new Set(),
  decision: new Set(),
  knowledge: new Set(['decision']),
  verification: new Set(['decision']),
  orchestrator: new Set(['runtime', 'decision', 'knowledge'])
})

const IMPORT_SPEC_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g

function listImportSpecifiers(filePath) {
  const src = fs.readFileSync(filePath, 'utf8')
  const specs = []
  for (const m of src.matchAll(IMPORT_SPEC_RE)) {
    specs.push(m[1])
  }
  return specs
}

test('root worker/ contains only main.mjs and index.mjs plus the 5 symmetric domains', () => {
  const entries = fs.readdirSync(WORKER_ROOT, { withFileTypes: true })
  const rootFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => e.name).sort()
  assert.deepEqual(rootFiles, ['index.mjs', 'main.mjs'])

  const dirs = entries.filter((e) => e.isDirectory() && e.name !== 'eval-datasets').map((e) => e.name).sort()
  assert.deepEqual(dirs, [...EXPECTED_DOMAINS].sort())

  for (const domain of EXPECTED_DOMAINS) {
    const barrelPath = path.join(WORKER_ROOT, domain, 'index.mjs')
    assert.equal(fs.existsSync(barrelPath), true, `missing domain barrel: worker/${domain}/index.mjs`)
  }
})

test('worker/index.mjs exposes all 5 domain namespaces and key entrypoints', () => {
  assert.deepEqual([...backend.BACKEND_DOMAINS], EXPECTED_DOMAINS)
  assert.equal(typeof backend.createWorkerRuntime, 'function')
  assert.equal(typeof backend.computeStatusBarPayload, 'function')

  // Spot-check consolidated symbols across every domain barrel
  assert.equal(typeof backend.runtime.runHeadlessWorker, 'function')
  assert.equal(typeof backend.decision.routeWithBudgetUtility, 'function')
  assert.equal(typeof backend.decision.evaluateProbeContrast, 'function')
  assert.equal(typeof backend.knowledge.decideMemoryRecallPlan, 'function')
  assert.equal(typeof backend.knowledge.dryRunHarnessResolution, 'function')
  assert.equal(typeof backend.verification.runVerificationPipeline, 'function')
  assert.equal(typeof backend.orchestrator.createAutoScheduler, 'function')
  assert.equal(typeof backend.orchestrator.evaluateJobLiveness, 'function')
  assert.equal(typeof backend.orchestrator.buildHiddenWorkerHandoff, 'function')
  assert.equal(typeof backend.orchestrator.createSupervisorChatManager, 'function')
})

test('all cross-domain imports go through <domain>/index.mjs and obey strict Acyclic DAG', () => {
  const violations = []
  for (const domain of EXPECTED_DOMAINS) {
    const domainDir = path.join(WORKER_ROOT, domain)
    const files = fs.readdirSync(domainDir).filter((f) => f.endsWith('.mjs'))
    for (const file of files) {
      const fullPath = path.join(domainDir, file)
      for (const spec of listImportSpecifiers(fullPath)) {
        if (!spec.startsWith('../')) continue
        const parts = spec.replace(/^\.\.\//, '').split('/')
        const targetDomain = parts[0]
        if (!EXPECTED_DOMAINS.includes(targetDomain)) {
          violations.push(`${domain}/${file} imports non-domain relative path: ${spec}`)
          continue
        }
        if (parts[1] !== 'index.mjs' || parts.length !== 2) {
          violations.push(`${domain}/${file} bypasses ${targetDomain}/index.mjs barrel: ${spec}`)
        }
        if (!ALLOWED_DOMAIN_DEPS[domain].has(targetDomain)) {
          violations.push(`DAG violation: ${domain}/${file} must not depend on ${targetDomain}`)
        }
      }
    }
  }
  assert.deepEqual(violations, [], `Architecture boundary violations:\n${violations.join('\n')}`)
})

test('worker/main.mjs and bin/sa-* CLIs import backend modules exclusively through domain barrels', () => {
  const violations = []

  for (const spec of listImportSpecifiers(path.join(WORKER_ROOT, 'main.mjs'))) {
    if (!spec.startsWith('./')) continue
    const parts = spec.replace(/^\.\//, '').split('/')
    if (!EXPECTED_DOMAINS.includes(parts[0]) || parts[1] !== 'index.mjs' || parts.length !== 2) {
      violations.push(`worker/main.mjs bypasses domain barrel: ${spec}`)
    }
  }

  for (const binName of fs.readdirSync(BIN_ROOT)) {
    const fullPath = path.join(BIN_ROOT, binName)
    if (!fs.statSync(fullPath).isFile()) continue
    for (const spec of listImportSpecifiers(fullPath)) {
      if (!spec.startsWith('../worker/')) continue
      const parts = spec.replace(/^\.\.\/worker\//, '').split('/')
      if (!EXPECTED_DOMAINS.includes(parts[0]) || parts[1] !== 'index.mjs' || parts.length !== 2) {
        violations.push(`bin/${binName} bypasses domain barrel: ${spec}`)
      }
    }
  }

  assert.deepEqual(violations, [], `Entrypoint barrel violations:\n${violations.join('\n')}`)
})
