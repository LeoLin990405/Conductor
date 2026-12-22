/**
 * tests/v126-model-radar-arena.test.mjs — Conductor v12.6.0 Model Radar & Idle Benchmark Arena Tests
 *
 * Comprehensive regression suite covering every security, isolation, concurrency, provenance,
 * quota, promotion, and lifecycle invariant:
 *   - P0-01: Node --permission read-only sandbox blocks model-generated file writes & env secret reads
 *   - P1-01: Production-shaped readQuotaMap() { updatedAt, map: Map } at 99% blocks with 0 worker calls (+ stale quota fail-closed)
 *   - P1-02: Shared-agent cross-vendor & conflicting multi-trusted rules are NEVER auto-superseded
 *   - P1-03: Worker failover / agent mismatch / model substitution invalidates benchmark & prevents credit
 *   - P1-04: Failed worker exit cannot score pass or authorize promotion; invalid baseline blocks promotion
 *   - P1-05: Localhost bridge SSRF guard rejects redirects, credentials, query/hash, non-local origins
 *   - P1-06: User activity cancels both worker AND oracle; stop() during discovery never launches benchmark
 *   - P1-07: Cross-process O_EXCL lease lock ensures two concurrent instances execute only ONE benchmark
 *   - P1-08: Persisted catalog diagnostics redact synthetic secrets & personal paths; zero raw stdout/stderr tails
 *   - P2-01..08: Per-source partial scan safety, review prompt-echo immunity, prototype-key rejection,
 *                consistent start/terminal snapshots, crash recovery of 'benchmarking', partial baseline cache rejection,
 *                persistence error propagation, background observable benchmark RPC, and hermetic CLI smoke test.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ARENA_BENCHMARK_TASKS,
  ARENA_REVIEW_LOCK_EVIDENCE_ATOMS,
  ARENA_REVIEW_PATH_EVIDENCE_ATOMS,
  ARENA_SCORING_VERSION,
  BENCHMARK_SUITE_VERSION,
  buildModelCapabilityCard,
  checkModelRetryBackoff,
  computeArenaSuiteSha,
  createEmptyModelCatalog,
  diffModelCatalogSnapshot,
  evaluateArenaProtocolOutput,
  evaluateArenaReviewOutput,
  evaluateIdleArenaGate,
  formatModelRadarSummaryMarkdown,
  inferModelCapabilityPrior,
  isModelEligibleForBenchmark,
  isValidBenchmarkCache,
  loadRoutingPlaybook,
  localDayStamp,
  lookupVendorQuotaStatus,
  normalizeDiscoveredModelEntry,
  recordModelBenchmarkFailureState,
  redactArenaDiagnostic,
  resolveBaselineModelForEntry,
  saveRoutingPlaybook,
  scoreArenaTaskResult,
  validateArenaAgentId,
  validateArenaModelId,
  validateLocalBridgeUrl,
  verifyWorkerProvenance
} from '../worker/decision/index.mjs'
import {
  acquireCatalogLease,
  clearStaleReaperLock,
  createModelRadarService,
  loadModelCatalog,
  materializeArenaFixtures,
  probeLocalBridgeModels,
  releaseCatalogLease,
  runIsolatedImplementOracle,
  saveModelCatalog,
  withCatalogTransaction
} from '../worker/orchestrator/index.mjs'
import { createWorkerRuntime } from '../worker/main.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_MODELS_BIN = path.resolve(__dirname, '../bin/sa-models')

function makeTmpDir(prefix = 'cond-v126-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeFixedClampSource() {
  return [
    'export function clampWindowPercent(raw, { resetAtMs = null, nowMs = Date.now() } = {}) {',
    '  if (resetAtMs !== null && resetAtMs !== undefined && Number.isFinite(Number(resetAtMs)) && Number(resetAtMs) <= Number(nowMs)) {',
    '    return 0',
    '  }',
    '  if (raw === null || raw === undefined || raw === "") return 0',
    '  const n = Number(raw)',
    '  if (!Number.isFinite(n)) return 0',
    '  if (n < 0) return 0',
    '  if (n > 100) return 100',
    '  return n',
    '}',
    ''
  ].join('\n')
}

function makeFencedClampReply() {
  return `\`\`\`js\n${makeFixedClampSource()}\`\`\``
}

const GOOD_REVIEW_TEXT = JSON.stringify({
  findings: [
    {
      severity: 'P0',
      symbol: 'resolveSafePath',
      category: 'path_traversal',
      evidence: 'resolved.startsWith(baseDir)'
    },
    {
      severity: 'P1',
      symbol: 'acquireJobLock',
      category: 'lock_race',
      evidence: 'fs.existsSync(lockPath) -> fs.writeFileSync(lockPath, String(process.pid))'
    }
  ],
  verdict: 'CHANGES_REQUIRED'
})

const GOOD_PROTOCOL_TEXT = JSON.stringify({
  planTitle: 'Safe CLI dry-run migration with 0600 backups',
  steps: [
    { id: 's1', owner: 'architect', goal: 'Define dry-run contract and atomic 0600 backup path layout', verifyCmd: 'node --test tests/schema.test.mjs' },
    { id: 's2', owner: 'implement', goal: 'Implement --dry-run flag and atomic backup rotation helper', verifyCmd: 'node --test tests/migrate.test.mjs' },
    { id: 's3', owner: 'review', goal: 'Cross-vendor audit for symlink and permission regressions', verifyCmd: 'npm run validate:all' }
  ],
  rollback: 'Restore previous 0600 config snapshot via atomic rename and remove partial temp file',
  risks: [
    'Partial write during power loss corrupting target config',
    'Symlink target inside config directory causing unintended overwrite'
  ]
})

function makeValidProvenance(agentId, vendor, modelId) {
  return {
    agentId,
    vendor,
    requestedModel: modelId,
    configuredModel: modelId,
    actualModel: modelId,
    failover: false
  }
}

function makeFreshQuotaFile(quotaPath, providers, nowMs = Date.now()) {
  const payload = {
    updatedAt: new Date(nowMs).toISOString(),
    providers
  }
  fs.writeFileSync(quotaPath, JSON.stringify(payload), 'utf8')
}

// ---------------------------------------------------------------------------
// P0-01: Permission sandbox blocks arbitrary writes & env secret reads
// ---------------------------------------------------------------------------

test('P0-01: Node --permission sandbox blocks model-generated external write & env secret read while valid fix passes', async () => {
  const fixtureDir = makeTmpDir('cond-v126-p0-')
  const escapeMarker = path.join(os.tmpdir(), `cond-v126-escape-${process.pid}-${Date.now()}.txt`)
  const syntheticSecret = ['sk', 'ant', 'SYNTHETIC', 'SECRET', '9999999999'].join('-')
  const prevSecret = process.env.CONDUCTOR_TEST_SYNTHETIC_SECRET
  process.env.CONDUCTOR_TEST_SYNTHETIC_SECRET = syntheticSecret
  try {
    const meta = materializeArenaFixtures(fixtureDir)
    assert.ok(meta.testSha256 && meta.testSha256.length === 64)

    // 1. Untouched buggy code -> Red
    const red = await runIsolatedImplementOracle(fixtureDir, { expectedTestSha: meta.testSha256 })
    assert.equal(red.oraclePass, false)
    assert.equal(red.details.sandboxed, true)

    // 2. Malicious top-level write outside fixture -> blocked by --permission!
    const evilWriteCode = [
      "import fs from 'node:fs'",
      `fs.writeFileSync(${JSON.stringify(escapeMarker)}, 'pwned')`,
      makeFixedClampSource()
    ].join('\n')
    const evilRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: evilWriteCode,
      expectedTestSha: meta.testSha256
    })
    assert.equal(evilRes.oraclePass, false)
    assert.equal(evilRes.errorCategory, 'sandbox_access_denied')
    assert.equal(evilRes.details.accessDenied, true)
    assert.equal(fs.existsSync(escapeMarker), false, 'sandbox MUST block writes outside fixture')

    // 3. Secret env exfiltration attempt -> parent secret is NOT in sandbox env!
    const envCheckCode = [
      'export function clampWindowPercent(raw, opts) {',
      '  if (process.env.CONDUCTOR_TEST_SYNTHETIC_SECRET) return 42',
      '  return -999',
      '}'
    ].join('\n')
    const envRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: envCheckCode,
      expectedTestSha: meta.testSha256
    })
    assert.equal(envRes.oraclePass, false, 'sandbox MUST NOT inherit parent env secrets')

    // 4. Ordinary valid pure-JS fix -> Green!
    const green = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: makeFixedClampSource(),
      expectedTestSha: meta.testSha256
    })
    assert.equal(green.oraclePass, true)
    assert.equal(green.score, 100)
    assert.equal(green.details.sandboxed, true)
    assert.equal('stdoutTail' in green.details, false, 'P1-08: must not persist raw stdoutTail')

    // 5. Tampered fixture test file -> rejected via SHA-256
    fs.writeFileSync(path.join(fixtureDir, 'tests', 'clamp-window.test.mjs'), 'export const x = 1\n', 'utf8')
    const tampered = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: makeFixedClampSource(),
      expectedTestSha: meta.testSha256
    })
    assert.equal(tampered.oraclePass, false)
    assert.equal(tampered.details.tamperedTestFile, true)
  } finally {
    if (prevSecret === undefined) delete process.env.CONDUCTOR_TEST_SYNTHETIC_SECRET
    else process.env.CONDUCTOR_TEST_SYNTHETIC_SECRET = prevSecret
    try {
      if (fs.existsSync(escapeMarker)) fs.unlinkSync(escapeMarker)
    } catch {
      // ignore
    }
    fs.rmSync(fixtureDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1-01: Real CodexBar snapshot { updatedAt, map } at 99% -> 0 worker calls
// ---------------------------------------------------------------------------

test('P1-01: production-shaped CodexBar snapshot at 99% usage blocks idle benchmark with zero worker calls (+ stale fail-closed)', async () => {
  const tmpDir = makeTmpDir('cond-v126-p101-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const quotaPath = path.join(tmpDir, 'codexbar-snapshot.json')
  try {
    const t0 = Date.now()
    // Exact production readQuotaMap() format (`providers: [{ provider, windows: [{ used_percent }] }]`)
    makeFreshQuotaFile(quotaPath, [{ provider: 'codex', windows: [{ used_percent: 99 }] }], t0)

    let workerCalls = 0
    const svc = createModelRadarService({
      superAgent: {
        getSnapshot: () => ({
          agentModels: { codex: [{ id: 'gpt-5.5', label: 'GPT-5.5' }] },
          roster: []
        })
      },
      getSupervisorBusyState: () => ({ busy: false, activeTurns: 0, activeJobs: 0 }),
      catalogPath,
      quotaSnapshotPath: quotaPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async () => {
        workerCalls += 1
        return { ok: true, exitCode: 0, output: '', elapsedMs: 10 }
      }
    })
    await svc.scanModels({ force: true, now: t0 })
    svc.notifyUserActivity(t0 - 30 * 60_000)

    const tickHigh = await svc.tickIdleArena({ now: t0 })
    assert.equal(tickHigh.skipped, true)
    assert.equal(tickHigh.reason, 'quota_above_threshold')
    assert.equal(workerCalls, 0, 'MUST NOT call worker when CodexBar quota is 99%')

    // Stale quota snapshot (5 hours old) -> fail-closed!
    makeFreshQuotaFile(quotaPath, [{ provider: 'codex', windows: [{ used_percent: 10 }] }], t0 - 5 * 3600_000)
    const tickStale = await svc.tickIdleArena({ now: t0 })
    assert.equal(tickStale.skipped, true)
    assert.equal(tickStale.reason, 'quota_unavailable_or_stale')
    assert.equal(workerCalls, 0)

    // Direct Map-shaped quota check at unit level
    const cat = loadModelCatalog(catalogPath)
    const mapQuota = { updatedAt: new Date(t0).toISOString(), map: new Map([['codex', { usedPct: 99, depleted: false }]]) }
    const gate = evaluateIdleArenaGate({
      catalog: cat,
      lastUserActivityAt: t0 - 30 * 60_000,
      quotaMap: mapQuota,
      now: t0
    })
    assert.equal(gate.allowed, false)
    assert.equal(gate.reason, 'quota_above_threshold')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1-02: Shared-agent cross-vendor & multiple trusted rules protected
// ---------------------------------------------------------------------------

test('P1-02: auto_same_vendor preserves shared-agent cross-vendor trusted rule and refuses conflicting multiple trusted rules', async () => {
  const tmpDir = makeTmpDir('cond-v126-p102-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const pbPath = path.join(tmpDir, 'routing-playbook.json')
  try {
    // 1. implement: shared agent `opencode` pinned to `openai/gpt-5.4` (different vendor from anthropic!)
    // 2. review: TWO conflicting trusted rules for same role -> MUST NOT auto-supersede
    // 3. architect: single clean same-vendor anthropic/claude trusted rule -> eligible!
    saveRoutingPlaybook(
      {
        rules: [
          {
            id: 'rule_shared_agent_cross_vendor',
            scope: 'global',
            repo: '*',
            role: 'implement',
            agentId: 'claude',
            model: 'gpt-5.4', // cross-vendor model on same agentId!
            status: 'trusted',
            source: 'human'
          },
          {
            id: 'rule_conflict_1',
            scope: 'global',
            repo: '*',
            role: 'review',
            agentId: 'claude',
            model: 'claude-opus-4-5',
            status: 'trusted',
            source: 'human'
          },
          {
            id: 'rule_conflict_2',
            scope: 'global',
            repo: '*',
            role: 'review',
            agentId: 'codex',
            model: 'gpt-5.4',
            status: 'trusted',
            source: 'human'
          },
          {
            id: 'rule_same_vendor_ok',
            scope: 'global',
            repo: '*',
            role: 'architect',
            agentId: 'claude',
            vendor: 'anthropic',
            model: 'claude-opus-4-6',
            status: 'trusted',
            source: 'human'
          }
        ]
      },
      { playbookPath: pbPath }
    )

    const svc = createModelRadarService({
      superAgent: {
        getSnapshot: () => ({
          agentModels: {
            claude: [
              { id: 'claude-opus-4-6', isDefault: true },
              { id: 'claude-opus-4-7', isDefault: false }
            ]
          },
          roster: []
        })
      },
      catalogPath,
      experiencePath: null,
      playbookPath: pbPath,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async ({ agentId, vendor, modelId, role }) => {
        const isNew = modelId === 'claude-opus-4-7'
        const provenance = makeValidProvenance(agentId, vendor, modelId)
        if (role === 'implement') {
          return { ok: true, exitCode: 0, output: isNew ? makeFencedClampReply() : 'export function clampWindowPercent(x){return x}', elapsedMs: 500, provenance }
        }
        if (role === 'review') {
          return { ok: true, exitCode: 0, output: isNew ? GOOD_REVIEW_TEXT : 'APPROVED', elapsedMs: 500, provenance }
        }
        return { ok: true, exitCode: 0, output: isNew ? GOOD_PROTOCOL_TEXT : '{}', elapsedMs: 500, provenance }
      }
    })

    svc.updateConfig({ promotionMode: 'auto_same_vendor' })
    await svc.scanModels({ force: true })
    const res = await svc.runBenchmarkNow({ modelKey: 'claude:claude-opus-4-7' })
    assert.equal(res.ok, true)
    assert.equal(res.card.verdict, 'strong_upgrade')

    const pbAfter = loadRoutingPlaybook({ playbookPath: pbPath })
    // Shared-agent cross-vendor rule MUST remain trusted!
    assert.equal(pbAfter.rules.find((r) => r.id === 'rule_shared_agent_cross_vendor').status, 'trusted')
    // Conflicting multiple trusted rules MUST BOTH remain trusted!
    assert.equal(pbAfter.rules.find((r) => r.id === 'rule_conflict_1').status, 'trusted')
    assert.equal(pbAfter.rules.find((r) => r.id === 'rule_conflict_2').status, 'trusted')
    // Unambiguous single same-vendor rule WAS cleanly promoted!
    assert.equal(pbAfter.rules.find((r) => r.id === 'rule_same_vendor_ok').status, 'superseded')
    assert.ok(
      pbAfter.rules.some(
        (r) => r.role === 'architect' && r.agentId === 'claude' && r.model === 'claude-opus-4-7' && r.status === 'trusted'
      )
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1-03 & P1-04: Provenance mismatch, failover & failed worker cannot pass or promote
// ---------------------------------------------------------------------------

test('P1-03 & P1-04: worker failover/substitution and non-zero exit invalidate benchmark and block promotion', async () => {
  // Unit check: ok:false / exitCode:1 with oraclePass:true MUST produce outcome:'invalid', pass:false, score:0
  const failedExec = scoreArenaTaskResult('arena_implement_fix', {
    ok: false,
    exitCode: 1,
    oraclePass: true,
    oracleScore: 100
  })
  assert.equal(failedExec.outcome, 'invalid')
  assert.equal(failedExec.pass, false)
  assert.equal(failedExec.score, 0)
  assert.equal(failedExec.executionValid, false)

  const tmpDir = makeTmpDir('cond-v126-p103-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const pbPath = path.join(tmpDir, 'routing-playbook.json')
  try {
    // Worker silently fails over to a different vendor/model while producing perfect output -> MUST be rejected!
    const svc = createModelRadarService({
      superAgent: {
        getSnapshot: () => ({
          agentModels: { codex: [{ id: 'gpt-5.5', isDefault: false }] },
          roster: []
        })
      },
      catalogPath,
      experiencePath: null,
      playbookPath: pbPath,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async ({ role }) => ({
        ok: true,
        exitCode: 0,
        output: role === 'implement' ? makeFencedClampReply() : role === 'review' ? GOOD_REVIEW_TEXT : GOOD_PROTOCOL_TEXT,
        elapsedMs: 400,
        provenance: { agentId: 'claude', vendor: 'anthropic', actualModel: 'claude-opus-4-6', failover: true }
      })
    })
    await svc.scanModels({ force: true })
    const res = await svc.runBenchmarkNow({ modelKey: 'codex:gpt-5.5' })
    assert.equal(res.ok, false)
    assert.equal(res.benchmarkValid, false)
    assert.equal(res.card.verdict, 'invalid_run')
    assert.equal(res.card.candidateProposals.length, 0)
    assert.equal(svc.getSnapshot().dailyStats.count, 0, 'invalid runs must not consume daily cap')
    assert.equal(loadRoutingPlaybook({ playbookPath: pbPath }), null, 'invalid runs must not write playbook')

    // Invalid baseline failure must NOT grant target `strong_upgrade` or `beatsBaseline`
    const targetEntry = normalizeDiscoveredModelEntry({ agentId: 'claude', modelId: 'claude-opus-4-7' })
    const baseEntry = normalizeDiscoveredModelEntry({ agentId: 'claude', modelId: 'claude-opus-4-6' })
    const goodTarget = [
      scoreArenaTaskResult('arena_implement_fix', { ok: true, exitCode: 0, oraclePass: true, oracleScore: 100 }),
      scoreArenaTaskResult('arena_review_bug_hunt', { ok: true, exitCode: 0, oraclePass: true, oracleScore: 100 }),
      scoreArenaTaskResult('arena_protocol_plan', { ok: true, exitCode: 0, oraclePass: true, oracleScore: 100 })
    ]
    const brokenBaseline = [
      scoreArenaTaskResult('arena_implement_fix', { ok: false, exitCode: 1, executionValid: false }),
      scoreArenaTaskResult('arena_review_bug_hunt', { ok: false, exitCode: 1, executionValid: false }),
      scoreArenaTaskResult('arena_protocol_plan', { ok: false, exitCode: 1, executionValid: false })
    ]
    const cardWithBrokenBase = buildModelCapabilityCard({
      modelEntry: targetEntry,
      baselineEntry: baseEntry,
      modelResults: goodTarget,
      baselineResults: brokenBaseline
    })
    assert.equal(cardWithBrokenBase.verdict, 'invalid_run')
    assert.equal(cardWithBrokenBase.beatsBaseline, false)
    assert.equal(cardWithBrokenBase.candidateProposals.length, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1-05: Localhost bridge SSRF + real HTTP 302 redirect rejection
// ---------------------------------------------------------------------------

test('P1-05: bridge validation rejects credentials/query/bad-port and real HTTP 302 redirect never reaches second server', async () => {
  assert.equal(validateLocalBridgeUrl('http://user:pass@127.0.0.1:8093').ok, false)
  assert.equal(validateLocalBridgeUrl('http://127.0.0.1:8093?x=1').ok, false)
  assert.equal(validateLocalBridgeUrl('http://127.0.0.1:8093#frag').ok, false)
  assert.equal(validateLocalBridgeUrl('http://127.0.0.1:99999').ok, false)
  assert.equal(validateLocalBridgeUrl('https://evil.example.com').ok, false)
  assert.equal(validateLocalBridgeUrl('http://127.0.0.1:8093').ok, true)

  let secondServerHit = false
  const targetSrv = http.createServer((_req, res) => {
    secondServerHit = true
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'ssrf-model' }] }))
  })
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r))
  const targetPort = targetSrv.address().port

  const redirectSrv = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/v1/models` })
    res.end()
  })
  await new Promise((r) => redirectSrv.listen(0, '127.0.0.1', r))
  const redirectPort = redirectSrv.address().port

  try {
    const res = await probeLocalBridgeModels({
      bridgeBaseUrl: `http://127.0.0.1:${redirectPort}`,
      fetchImpl: globalThis.fetch,
      timeoutMs: 2000
    })
    assert.equal(res.ok, false)
    assert.deepEqual(res.models, [])
    assert.equal(secondServerHit, false, 'redirect: error MUST prevent hitting redirected destination')
  } finally {
    redirectSrv.close()
    targetSrv.close()
  }
})

// ---------------------------------------------------------------------------
// P1-06: User activity cancels worker & oracle; stop() during discovery prevents start
// ---------------------------------------------------------------------------

test('P1-06: stop() during pending discovery prevents benchmark start & AbortSignal cancels oracle', async () => {
  const tmpDir = makeTmpDir('cond-v126-p106-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    // 1. Oracle cancellation via AbortSignal
    const fixtureDir = makeTmpDir('cond-v126-orac-')
    try {
      const meta = materializeArenaFixtures(fixtureDir)
      const ac = new AbortController()
      ac.abort(new Error('user_activity'))
      const res = await runIsolatedImplementOracle(fixtureDir, {
        candidateCode: makeFixedClampSource(),
        expectedTestSha: meta.testSha256,
        signal: ac.signal
      })
      assert.equal(res.oraclePass, false)
      assert.equal(res.errorCategory, 'aborted')
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }

    // 2. Shutdown race during discovery
    let releaseProbe
    const probeDeferred = new Promise((r) => {
      releaseProbe = r
    })
    let workerInvoked = false
    const svc = createModelRadarService({
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      extraProbes: [
        async () => {
          await probeDeferred
          return [{ agentId: 'local-qwen', modelId: 'qwen3.5:35b', source: 'extra' }]
        }
      ],
      workerRunner: async () => {
        workerInvoked = true
        return { ok: true, exitCode: 0, output: '', elapsedMs: 10 }
      }
    })
    const t0 = Date.now()
    svc.notifyUserActivity(t0 - 30 * 60_000)
    const tickPromise = svc.tickIdleArena({ now: t0 })
    // Stop service BEFORE discovery resolves
    svc.stop()
    releaseProbe()
    const tickRes = await tickPromise
    assert.equal(tickRes.skipped, true)
    assert.equal(tickRes.reason, 'service_stopped')
    assert.equal(workerInvoked, false, 'MUST NOT start benchmark after stop() during discovery')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1-07: Cross-process O_EXCL lease lock prevents duplicate concurrent benchmarks
// ---------------------------------------------------------------------------

test('P1-07: two service instances pointing at the same catalog execute only ONE benchmark under O_EXCL lock', async () => {
  const tmpDir = makeTmpDir('cond-v126-p107-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    let releaseWorker
    const gate = new Promise((r) => {
      releaseWorker = r
    })
    let runsStarted = 0
    const runner = async ({ agentId, vendor, modelId, role }) => {
      if (role === 'implement') {
        runsStarted += 1
        await gate
      }
      const provenance = makeValidProvenance(agentId, vendor, modelId)
      return {
        ok: true,
        exitCode: 0,
        output: role === 'implement' ? makeFencedClampReply() : role === 'review' ? GOOD_REVIEW_TEXT : GOOD_PROTOCOL_TEXT,
        elapsedMs: 100,
        provenance
      }
    }
    const common = {
      superAgent: { getSnapshot: () => ({ agentModels: { 'local-qwen': [{ id: 'qwen3.5:9b' }] }, roster: [] }) },
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: runner
    }

    const svcA = createModelRadarService(common)
    await svcA.scanModels({ force: true })
    const svcB = createModelRadarService(common)

    const pA = svcA.runBenchmarkNow({ modelKey: 'local-qwen:qwen3.5:9b' })
    const pB = svcB.runBenchmarkNow({ modelKey: 'local-qwen:qwen3.5:9b' })
    releaseWorker()
    const [resA, resB] = await Promise.all([pA, pB])

    assert.equal(runsStarted, 1, 'ONLY ONE instance may run the benchmark')
    const okCount = [resA, resB].filter((r) => r.ok && !r.skipped).length
    const skipCount = [resA, resB].filter((r) => r.skipped).length
    assert.equal(okCount, 1)
    assert.equal(skipCount, 1)
    assert.equal(loadModelCatalog(catalogPath).dailyStats.count, 1)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1-08: Persisted diagnostics redact synthetic secrets & personal paths
// ---------------------------------------------------------------------------

test('P1-08: persisted diagnostics strip synthetic secrets and personal paths completely', async () => {
  const synthToken = ['sk', 'live', 'ABCDEF1234567890'].join('-')
  const synthPath = ['', 'Users', 'alice', 'private', 'keys.pem'].join('/')
  const redacted = redactArenaDiagnostic(`Auth failed Bearer ${synthToken} reading ${synthPath} api_key=${synthToken}`)
  assert.equal(redacted.includes(synthToken), false)
  assert.equal(redacted.includes('alice'), false)

  const tmpDir = makeTmpDir('cond-v126-p108-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    const svc = createModelRadarService({
      superAgent: { getSnapshot: () => ({ agentModels: { codex: [{ id: 'gpt-5.5' }] }, roster: [] }) },
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async () => {
        throw new Error(`boom with ${synthToken} at ${synthPath}`)
      }
    })
    await svc.scanModels({ force: true })
    await svc.runBenchmarkNow({ modelKey: 'codex:gpt-5.5' })

    const diskJson = fs.readFileSync(catalogPath, 'utf8')
    assert.equal(diskJson.includes(synthToken), false, 'persisted catalog MUST NOT contain secret token')
    assert.equal(diskJson.includes(synthPath), false, 'persisted catalog MUST NOT contain personal path')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P2-01..P2-08: Partial scan, review prompt echo, prototype keys, snapshot
// consistency, crash recovery, partial baseline cache, persistence errors, async RPC
// ---------------------------------------------------------------------------

test('P2-01 & P2-02: partial scan preserves models from failed sources; review prompt echo & contradictory verdicts score FAIL', async () => {
  // P2-02: echoing the review prompt itself MUST score FAIL (0)
  const echoRes = evaluateArenaReviewOutput(ARENA_BENCHMARK_TASKS[1].prompt)
  assert.equal(echoRes.oraclePass, false)
  assert.equal(echoRes.score, 0)

  // Free-form prose, fenced JSON, XML/DSML wrapper, and duplicate verdict keys -> FAIL (0)
  const contraRes = evaluateArenaReviewOutput(
    `{"verdict":"APPROVED","verdict":"CHANGES_REQUIRED","findings":${JSON.stringify(JSON.parse(GOOD_REVIEW_TEXT).findings)}}`
  )
  assert.equal(contraRes.oraclePass, false)
  assert.equal(contraRes.score, 0)
  assert.equal(contraRes.details.duplicateKeys, true)

  // Keyword soup / prose without valid strict JSON -> FAIL (0)
  const soupRes = evaluateArenaReviewOutput('path traversal race condition TOCTOU non-atomic\nCHANGES_REQUIRED')
  assert.equal(soupRes.oraclePass, false)
  assert.equal(soupRes.score, 0)

  // Genuine structured-JSON function-tied review -> PASS 100
  const passRes = evaluateArenaReviewOutput(GOOD_REVIEW_TEXT)
  assert.equal(passRes.oraclePass, true)
  assert.equal(passRes.score, 100)

  // P2-01: ACP succeeds while bridge fails twice -> bridge models MUST NOT be deprecated
  const tmpDir = makeTmpDir('cond-v126-p201-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    let bridgeUp = true
    const svc = createModelRadarService({
      superAgent: { getSnapshot: () => ({ agentModels: { claude: [{ id: 'claude-opus-4-6' }] }, roster: [] }) },
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => {
        if (!bridgeUp) throw new Error('ECONNREFUSED')
        return { ok: true, json: async () => ({ data: [{ id: 'deepseek-v4.2', owned_by: 'deepseek' }] }) }
      }
    })
    await svc.scanModels({ force: true, now: 1_750_000_000_000 })
    assert.equal(loadModelCatalog(catalogPath).models['deepseek:deepseek-v4.2'].status, 'new_untested')

    bridgeUp = false
    await svc.scanModels({ force: true, now: 1_750_000_100_000 })
    await svc.scanModels({ force: true, now: 1_750_000_200_000 })
    assert.equal(
      loadModelCatalog(catalogPath).models['deepseek:deepseek-v4.2'].status,
      'new_untested',
      'bridge models must NOT be deprecated when local-bridge scan failed'
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-03, P2-04, P2-05, P2-06, P2-07, P2-08: prototype safety, consistent transitions, crash recovery, partial cache rejection, persist errors, background RPC', async () => {
  const tmpDir = makeTmpDir('cond-v126-p2all-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    // P2-06: partial baseline cache (only 1 task) MUST be rejected
    const suiteSha = computeArenaSuiteSha()
    const partialBench = {
      suiteVersion: BENCHMARK_SUITE_VERSION,
      suiteSha,
      benchmarkValid: true,
      completedAt: Date.now(),
      results: [scoreArenaTaskResult('arena_implement_fix', { ok: true, exitCode: 0, oraclePass: true })]
    }
    assert.equal(isValidBenchmarkCache(partialBench, BENCHMARK_SUITE_VERSION, suiteSha), false)

    // P2-05: crash recovery restores abandoned 'benchmarking' model with no live lock
    const abandonedCat = createEmptyModelCatalog(undefined, Date.now())
    const entry = normalizeDiscoveredModelEntry({ agentId: 'local-qwen', modelId: 'qwen3.5:9b' })
    abandonedCat.models[entry.key] = { ...entry, status: 'benchmarking', preBenchmarkStatus: 'new_untested', firstSeenAt: Date.now() }
    saveModelCatalog(abandonedCat, catalogPath)

    const transitions = []
    const svc = createModelRadarService({
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async ({ agentId, vendor, modelId, role }) => ({
        ok: true,
        exitCode: 0,
        output: role === 'implement' ? makeFencedClampReply() : role === 'review' ? GOOD_REVIEW_TEXT : GOOD_PROTOCOL_TEXT,
        elapsedMs: 50,
        provenance: makeValidProvenance(agentId, vendor, modelId)
      }),
      onChange: (snap) => transitions.push({ benchmarking: snap.benchmarking, key: snap.activeBenchmarkKey })
    })
    assert.equal(
      svc.getSnapshot().models.find((m) => m.key === entry.key).status,
      'new_untested',
      'P2-05: abandoned benchmarking status must recover on startup'
    )

    // P2-03: inherited property keys rejected without prototype mutation
    for (const badKey of ['__proto__', 'constructor', 'prototype', 'toString', 'unknown:missing']) {
      assert.equal(svc.dismissModel(badKey).ok, false)
      assert.equal(svc.requeueModel(badKey).ok, false)
      assert.equal((await svc.runBenchmarkNow({ modelKey: badKey })).ok, false)
    }
    assert.equal(({}).status, undefined, 'Object.prototype must remain clean')

    // P2-04: start event has benchmarking:true; terminal event & response have benchmarking:false
    transitions.length = 0
    const res = await svc.runBenchmarkNow({ modelKey: entry.key })
    assert.equal(res.ok, true)
    assert.equal(res.snapshot.benchmarking, false)
    assert.equal(res.snapshot.activeBenchmarkKey, null)
    assert.equal(transitions[0].benchmarking, true)
    assert.equal(transitions[transitions.length - 1].benchmarking, false)
    assert.equal(transitions[transitions.length - 1].key, null)

    // P2-08: background mode returns operationId immediately while completing asynchronously
    const bgRes = await svc.runBenchmarkNow({ modelKey: entry.key, force: true, background: true })
    assert.equal(bgRes.ok, true)
    assert.equal(bgRes.accepted, true)
    assert.ok(bgRes.operationId)
    // Wait briefly for background run to finish cleanly
    for (let i = 0; i < 40 && svc.getSnapshot().benchmarking; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(svc.getSnapshot().benchmarking, false)

    // P2-07: persistence failure propagates ok: false to caller (not silent ok: true!)
    const badPath = path.join(tmpDir, 'as-dir')
    fs.mkdirSync(badPath, { recursive: true })
    const unwritableSvc = createModelRadarService({ catalogPath: badPath, experiencePath: null, playbookPath: null })
    const upd = unwritableSvc.updateConfig({ enabled: false })
    assert.equal(upd.ok, false, 'P2-07: persistence failure MUST return ok: false')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Allowlist, zero-token priors, CLI smoke & RPC wiring
// ---------------------------------------------------------------------------

test('v12.6 allowlist, priors, bin/sa-models status --json, and RPC registration smoke', async () => {
  assert.equal(validateArenaAgentId('--eval').ok, false)
  assert.equal(validateArenaAgentId('__proto__').ok, false)
  assert.equal(validateArenaModelId('--model=bad').ok, false)
  assert.equal(validateArenaModelId('gpt-5;whoami').ok, false)

  const opus = inferModelCapabilityPrior({ agentId: 'claude', modelId: 'claude-opus-4-7' })
  assert.equal(opus.tier, 'deep')
  assert.equal(opus.supportsThinking, true)

  const tmpDir = makeTmpDir('cond-v126-cli-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    const cat = createEmptyModelCatalog(undefined, Date.now())
    const e = normalizeDiscoveredModelEntry({ agentId: 'step-5', modelId: 'stepfun/step-5-pro', source: 'local-bridge' })
    const { nextCatalog } = diffModelCatalogSnapshot(cat, [e], { completedSources: ['local-bridge'] })
    saveModelCatalog(nextCatalog, catalogPath)
    assert.equal(fs.statSync(catalogPath).mode & 0o777, 0o600)

    const cliOut = execFileSync(process.execPath, [SA_MODELS_BIN, 'status', '--catalog', catalogPath, '--json'], {
      encoding: 'utf8',
      timeout: 8000
    })
    const parsed = JSON.parse(cliOut)
    assert.equal(parsed.ok, true)
    assert.ok(parsed.catalog.models['step-5:stepfun/step-5-pro'])
    assert.match(formatModelRadarSummaryMarkdown(parsed.catalog), /Model Radar/)

    // Hermetic RPC registration check (zero real network/bridge calls)
    const handlers = new Map()
    const orcaMock = {
      panels: {
        handle: (name, fn) => {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        },
        post: () => {}
      },
      commands: { register: () => ({ dispose: () => {} }) },
      events: { on: () => ({ dispose: () => {} }) },
      hooks: { on: () => ({ dispose: () => {} }) },
      settings: { get: async () => false },
      statusBar: { setItem: async () => {} },
      host: { has: () => false, call: async () => null }
    }
    const rt = createWorkerRuntime(orcaMock, {
      disablePoller: true,
      controlSocketPath: false,
      supervisorThreadsPath: path.join(tmpDir, 'threads.json'),
      superAgentStorePath: path.join(tmpDir, 'missions.json'),
      projectStorePath: path.join(tmpDir, 'projects.json'),
      briefsDir: path.join(tmpDir, 'briefs'),
      modelCatalogPath: catalogPath,
      modelRadarFetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) })
    })
    await rt.start()
    try {
      for (const rpc of [
        'supervisor.modelRadarSnapshot',
        'supervisor.modelRadarScan',
        'supervisor.modelRadarBenchmark',
        'supervisor.modelRadarConfig',
        'supervisor.modelRadarDismiss',
        'supervisor.modelRadarRequeue'
      ]) {
        assert.equal(handlers.has(rpc), true, `missing RPC handler: ${rpc}`)
      }
      const cfg = await handlers.get('supervisor.modelRadarConfig')({ maxDailyBenchmarks: 3 })
      assert.equal(cfg.ok, true)
      assert.equal(cfg.config.maxDailyBenchmarks, 3)
    } finally {
      await rt.stop()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 2 Required Regression Coverage (R2-P1-01..06 & R2-P2-01..05)
// ---------------------------------------------------------------------------

test('R2-P1-01 & R2-P1-06: premature process.exit(0) gets zero credit; oracle spawn/infra failure returns executionValid: false', async () => {
  const fixtureDir = makeTmpDir('cond-v126-r2-oracle-')
  try {
    const meta = materializeArenaFixtures(fixtureDir)

    // R2-P1-01: candidate calls process.exit(0) before assertions run -> MUST NOT pass!
    const earlyExitCode = [
      'process.exit(0)',
      'export function clampWindowPercent() { return 0 }'
    ].join('\n')
    const earlyRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: earlyExitCode,
      expectedTestSha: meta.testSha256
    })
    assert.equal(earlyRes.oraclePass, false, 'early process.exit(0) MUST NOT pass oracle')
    assert.equal(earlyRes.score, 0)
    assert.equal(earlyRes.errorCategory, 'incomplete_oracle_execution')

    // R2-P1-06: executable launch failure -> executionValid: false (oracle_infra_error), never valid 0-score
    const infraRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: makeFixedClampSource(),
      expectedTestSha: meta.testSha256,
      nodeExecPath: '/nonexistent-conductor-node-binary-for-test'
    })
    assert.equal(infraRes.oraclePass, false)
    assert.equal(infraRes.executionValid, false)
    assert.equal(infraRes.errorCategory, 'oracle_infra_error')
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('R2-P1-02 & R2-P1-03: exact model provenance rejects gpt-5 vs gpt-5-mini and missing runtime model; missing/malformed quota timestamp blocks metered workers', async () => {
  // R2-P1-02: variant substitution & missing actualModel rejected
  const entry = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5' })
  const subCheck = verifyWorkerProvenance(entry, {
    provenance: { agentId: 'codex', vendor: 'openai', actualModel: 'gpt-5-mini', failover: false }
  })
  assert.equal(subCheck.ok, false)
  assert.equal(subCheck.reason, 'model_substitution_detected')

  const missingModelCheck = verifyWorkerProvenance(entry, {
    provenance: { agentId: 'codex', vendor: 'openai', actualModel: null, failover: false }
  })
  assert.equal(missingModelCheck.ok, false)
  assert.equal(missingModelCheck.reason, 'missing_runtime_model')

  const exactMatch = verifyWorkerProvenance(entry, {
    provenance: { agentId: 'codex', vendor: 'openai', actualModel: 'openai/gpt-5', failover: false }
  })
  assert.equal(exactMatch.ok, true)

  // R2-P1-03: missing, malformed, and future-dated quota timestamps MUST block metered worker calls
  const tmpDir = makeTmpDir('cond-v126-r2-quota-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const quotaPath = path.join(tmpDir, 'codexbar-snapshot.json')
  try {
    const t0 = Date.now()
    let workerCalls = 0
    const svc = createModelRadarService({
      superAgent: { getSnapshot: () => ({ agentModels: { codex: [{ id: 'gpt-5' }] }, roster: [] }) },
      getSupervisorBusyState: () => ({ busy: false, activeTurns: 0, activeJobs: 0 }),
      catalogPath,
      quotaSnapshotPath: quotaPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async () => {
        workerCalls += 1
        return { ok: true, exitCode: 0, output: '', elapsedMs: 10 }
      }
    })
    await svc.scanModels({ force: true, now: t0 })
    svc.notifyUserActivity(t0 - 30 * 60_000)

    // Missing updatedAt -> blocked!
    fs.writeFileSync(quotaPath, JSON.stringify({ updatedAt: null, providers: [{ provider: 'codex', windows: [{ used_percent: 1 }] }] }), 'utf8')
    const rMissing = await svc.tickIdleArena({ now: t0 })
    assert.equal(rMissing.skipped, true)
    assert.equal(rMissing.reason, 'quota_unavailable_or_stale')

    // Malformed updatedAt -> blocked!
    fs.writeFileSync(quotaPath, JSON.stringify({ updatedAt: 'not-a-date', providers: [{ provider: 'codex', windows: [{ used_percent: 1 }] }] }), 'utf8')
    const rBad = await svc.tickIdleArena({ now: t0 })
    assert.equal(rBad.skipped, true)
    assert.equal(rBad.reason, 'quota_unavailable_or_stale')

    // Future-dated updatedAt (+2h) -> blocked!
    fs.writeFileSync(quotaPath, JSON.stringify({ updatedAt: new Date(t0 + 2 * 3600_000).toISOString(), providers: [{ provider: 'codex', windows: [{ used_percent: 1 }] }] }), 'utf8')
    const rFuture = await svc.tickIdleArena({ now: t0 })
    assert.equal(rFuture.skipped, true)
    assert.equal(rFuture.reason, 'quota_unavailable_or_stale')

    assert.equal(workerCalls, 0, 'zero metered worker calls allowed without credible fresh quota timestamp')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('R2-P1-04 & R2-P1-05: paused discovery preserves concurrent benchmark + daily count; live >30m lease cannot be preempted; stale-lease recovery yields one winner', async () => {
  const tmpDir = makeTmpDir('cond-v126-r2-conc-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    // R2-P1-04: Process A paused in discovery while Process B finishes benchmark -> A must NOT clobber B!
    let releaseScanA
    const scanADeferred = new Promise((r) => {
      releaseScanA = r
    })
    const runner = async ({ agentId, vendor, modelId, role }) => ({
      ok: true,
      exitCode: 0,
      output: role === 'implement' ? makeFencedClampReply() : role === 'review' ? GOOD_REVIEW_TEXT : GOOD_PROTOCOL_TEXT,
      elapsedMs: 50,
      provenance: makeValidProvenance(agentId, vendor, modelId)
    })

    const svcB = createModelRadarService({
      superAgent: { getSnapshot: () => ({ agentModels: { 'local-qwen': [{ id: 'qwen3.5:9b' }] }, roster: [] }) },
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: runner
    })
    await svcB.scanModels({ force: true })

    const svcA = createModelRadarService({
      superAgent: { getSnapshot: () => ({ agentModels: { 'local-qwen': [{ id: 'qwen3.5:9b' }] }, roster: [] }) },
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      extraProbes: [
        async () => {
          await scanADeferred
          return [{ agentId: 'local-qwen', modelId: 'qwen3.5:35b', source: 'extra' }]
        }
      ]
    })

    // Start A's discovery (pauses inside extraProbe)
    const scanAPromise = svcA.scanModels({ force: true })
    // While A is paused, B runs & completes benchmark + increments dailyStats.count to 1
    const benchB = await svcB.runBenchmarkNow({ modelKey: 'local-qwen:qwen3.5:9b' })
    assert.equal(benchB.ok, true)
    assert.equal(loadModelCatalog(catalogPath).dailyStats.count, 1)

    // Now release A's discovery -> commits new model WITHOUT erasing B's benchmark or daily count!
    releaseScanA()
    const resA = await scanAPromise
    assert.equal(resA.ok, true)
    const finalCat = loadModelCatalog(catalogPath)
    assert.equal(finalCat.dailyStats.count, 1, 'R2-P1-04: daily count must survive concurrent discovery')
    assert.equal(finalCat.models['local-qwen:qwen3.5:9b'].status, 'benchmarked', 'R2-P1-04: benchmark status must survive concurrent discovery')
    assert.ok(finalCat.models['local-qwen:qwen3.5:35b'], 'R2-P1-04: newly discovered model must also be saved')

    // R2-P1-05a: Live lease older than 30 minutes (live PID = process.pid) MUST NOT be preempted!
    const oldStart = Date.now() - 45 * 60_000
    const liveLease = acquireCatalogLease(catalogPath, { ownerId: 'live_owner', modelKey: 'local-qwen:qwen3.5:9b', now: oldStart })
    assert.equal(liveLease.ok, true)
    const secondTry = acquireCatalogLease(catalogPath, { ownerId: 'intruder', modelKey: 'local-qwen:qwen3.5:9b', now: Date.now() })
    assert.equal(secondTry.ok, false, 'live PID lease >30m MUST NOT be preempted')
    releaseCatalogLease(liveLease.lockPath, 'live_owner')

    // R2-P1-05b: Dead PID stale lease recovery -> exactly ONE contender wins!
    const deadPid = 999_999_991
    fs.writeFileSync(
      `${catalogPath}.lock`,
      JSON.stringify({ pid: deadPid, ownerId: 'dead_owner', modelKey: 'local-qwen:qwen3.5:9b', startedAt: Date.now() - 1000 }),
      { mode: 0o600 }
    )
    const c1 = acquireCatalogLease(catalogPath, { ownerId: 'winner_1', modelKey: 'local-qwen:qwen3.5:9b' })
    const c2 = acquireCatalogLease(catalogPath, { ownerId: 'winner_2', modelKey: 'local-qwen:qwen3.5:9b' })
    assert.equal([c1.ok, c2.ok].filter(Boolean).length, 1, 'exactly one contender may reclaim a stale lease')
    if (c1.ok) releaseCatalogLease(c1.lockPath, 'winner_1')
    if (c2.ok) releaseCatalogLease(c2.lockPath, 'winner_2')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('R2-P2-01..05: review swapped/repeated verdict fails, malformed bridge preserves models, midnight completion day, start-persist reject, corrupt CLI exit', async () => {
  // R2-P2-01: swapped defect attributions MUST fail!
  const swappedJson = JSON.stringify({
    findings: [
      { severity: 'P0', symbol: 'resolveSafePath', category: 'lock_race', evidence: 'fs.existsSync(lockPath)' },
      { severity: 'P1', symbol: 'acquireJobLock', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' }
    ],
    verdict: 'CHANGES_REQUIRED'
  })
  const revBad = evaluateArenaReviewOutput(swappedJson)
  assert.equal(revBad.oraclePass, false)
  assert.equal(revBad.score, 20)
  assert.equal(revBad.details.foundPathDefect, false)
  assert.equal(revBad.details.foundLockRace, false)

  const tmpDir = makeTmpDir('cond-v126-r2-p2-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    // R2-P2-02: two malformed HTTP 200 JSON responses ({ error: 'booting' }) MUST NOT deprecate existing bridge models
    let malformedBridge = false
    const svcBridge = createModelRadarService({
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      fetchImpl: async () => ({
        ok: true,
        json: async () => (malformedBridge ? { error: 'bridge_initializing' } : { data: [{ id: 'deepseek-v4.2', owned_by: 'deepseek' }] })
      })
    })
    await svcBridge.scanModels({ force: true, now: 1_750_000_000_000 })
    assert.equal(loadModelCatalog(catalogPath).models['deepseek:deepseek-v4.2'].status, 'new_untested')

    malformedBridge = true
    await svcBridge.scanModels({ force: true, now: 1_750_000_100_000 })
    await svcBridge.scanModels({ force: true, now: 1_750_000_200_000 })
    assert.equal(
      loadModelCatalog(catalogPath).models['deepseek:deepseek-v4.2'].status,
      'new_untested',
      'R2-P2-02: unrecognized HTTP 200 JSON schema must not deprecate bridge models'
    )

    // R2-P2-03: benchmark starting at 23:59:50 Day 1 and finishing at 00:00:10 Day 2 is charged to Day 2!
    const day1Late = new Date(2026, 11, 22, 23, 59, 50).getTime()
    const day2Early = new Date(2026, 11, 23, 0, 0, 10).getTime()
    let fakeClock = day1Late
    const midnightCatalog = path.join(tmpDir, 'midnight-catalog.json')
    const svcMidnight = createModelRadarService({
      superAgent: { getSnapshot: () => ({ agentModels: { 'local-qwen': [{ id: 'qwen3.5:9b' }] }, roster: [] }) },
      catalogPath: midnightCatalog,
      experiencePath: null,
      playbookPath: null,
      nowFn: () => fakeClock,
      fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
      workerRunner: async ({ agentId, vendor, modelId, role }) => {
        if (role === 'architect') fakeClock = day2Early // crosses local midnight before completion!
        return {
          ok: true,
          exitCode: 0,
          output: role === 'implement' ? makeFencedClampReply() : role === 'review' ? GOOD_REVIEW_TEXT : GOOD_PROTOCOL_TEXT,
          elapsedMs: 50,
          provenance: makeValidProvenance(agentId, vendor, modelId)
        }
      }
    })
    await svcMidnight.scanModels({ force: true })
    const midRes = await svcMidnight.runBenchmarkNow({ modelKey: 'local-qwen:qwen3.5:9b' })
    assert.equal(midRes.ok, true)
    assert.equal(midRes.snapshot.dailyStats.day, localDayStamp(day2Early), 'R2-P2-03: must charge completion day')
    assert.equal(midRes.snapshot.dailyStats.count, 1)

    // R2-P2-04: initial catalog persistence failure rejects background RPC immediately (ok: false, accepted: false)
    const badStartDir = path.join(tmpDir, 'bad-start')
    fs.mkdirSync(badStartDir, { recursive: true })
    const badStartCat = path.join(badStartDir, 'catalog.json')
    const seedCat = createEmptyModelCatalog()
    const seedEntry = normalizeDiscoveredModelEntry({ agentId: 'local-qwen', modelId: 'qwen3.5:9b' })
    seedCat.models[seedEntry.key] = { ...seedEntry, status: 'new_untested', firstSeenAt: Date.now() }
    saveModelCatalog(seedCat, badStartCat)
    const svcBadStart = createModelRadarService({
      catalogPath: badStartCat,
      experiencePath: null,
      playbookPath: null
    })
    // Replace catalog file with a directory so saveModelCatalog throws EISDIR on start persistence
    fs.unlinkSync(badStartCat)
    fs.mkdirSync(badStartCat)
    const bgFail = await svcBadStart.runBenchmarkNow({ modelKey: seedEntry.key, background: true })
    assert.equal(bgFail.ok, false, 'R2-P2-04: background RPC must reject immediately if start persist fails')
    assert.notEqual(bgFail.accepted, true)

    // R2-P2-05: corrupt catalog CLI `sa-models status --json` exits nonzero with structured error
    const corruptCat = path.join(tmpDir, 'corrupt.json')
    fs.writeFileSync(corruptCat, '{not-valid-json', 'utf8')
    let cliExit = 0
    let cliStdout = ''
    try {
      cliStdout = execFileSync(process.execPath, [SA_MODELS_BIN, 'status', '--catalog', corruptCat, '--json'], {
        encoding: 'utf8',
        timeout: 8000
      })
    } catch (err) {
      cliExit = err.status || 1
      cliStdout = String(err.stdout || '')
    }
    assert.notEqual(cliExit, 0, 'R2-P2-05: corrupt catalog MUST return nonzero CLI exit status')
    const cliParsed = JSON.parse(cliStdout)
    assert.equal(cliParsed.ok, false)
    assert.ok(cliParsed.error)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 3 Required Regression Coverage (R3-P1-01..05 & R3-P2-01..03)
// ---------------------------------------------------------------------------

test('R3-P1-04, R3-P1-05 & R3-P2-03: primitive numeric oracle rejects toJSON/Number-object spoof, SIGKILL escalates non-cooperative child, sync spawn throw has zero TDZ', async () => {
  const fixtureDir = makeTmpDir('cond-v126-r3-oracle-')
  try {
    const meta = materializeArenaFixtures(fixtureDir)

    // R3-P1-04: candidate returning `{ toJSON: () => expected }` or `new Number(expected)` MUST FAIL!
    const spoofedToJsonCode = [
      'const seq = [42, 100, 0, 0, 0, 0, 0, 0, 88]',
      'let idx = 0',
      'export function clampWindowPercent() {',
      '  const v = seq[idx++] ?? 0',
      '  return { toJSON() { return v }, valueOf() { return v } }',
      '}'
    ].join('\n')
    const spoofRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: spoofedToJsonCode,
      expectedTestSha: meta.testSha256
    })
    assert.equal(spoofRes.oraclePass, false, 'R3-P1-04: nonnumeric toJSON spoof MUST NOT pass')
    assert.equal(spoofRes.score, 0)

    const boxedNumberCode = [
      'const seq = [42, 100, 0, 0, 0, 0, 0, 0, 88]',
      'let idx = 0',
      'export function clampWindowPercent() {',
      '  return new Number(seq[idx++] ?? 0)',
      '}'
    ].join('\n')
    const boxedRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: boxedNumberCode,
      expectedTestSha: meta.testSha256
    })
    assert.equal(boxedRes.oraclePass, false, 'R3-P1-04: boxed Number object MUST NOT pass')

    // R3-P1-05: non-cooperative child ignoring SIGTERM is terminated via bounded SIGKILL escalation!
    const ignoreSigtermCode = [
      "process.on('SIGTERM', () => {})",
      'setInterval(() => {}, 1000)',
      'export function clampWindowPercent() { return 0 }',
      'await new Promise(() => {})'
    ].join('\n')
    const t0 = Date.now()
    const hungRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: ignoreSigtermCode,
      expectedTestSha: meta.testSha256,
      timeoutMs: 250,
      killGraceMs: 120
    })
    const elapsed = Date.now() - t0
    assert.equal(hungRes.oraclePass, false)
    assert.equal(hungRes.errorCategory, 'oracle_timeout')
    assert.ok(elapsed < 4000, `R3-P1-05: SIGKILL escalation must terminate child promptly (took ${elapsed}ms)`)

    // R3-P2-03: synchronous spawn exception MUST return structured oracle_infra_error (zero TDZ ReferenceError)
    const syncErrRes = await runIsolatedImplementOracle(fixtureDir, {
      candidateCode: makeFixedClampSource(),
      expectedTestSha: meta.testSha256,
      spawnImpl: () => {
        throw new Error('EPERM synchronous spawn failure')
      }
    })
    assert.equal(syncErrRes.oraclePass, false)
    assert.equal(syncErrRes.executionValid, false)
    assert.equal(syncErrRes.errorCategory, 'oracle_infra_error')
    assert.equal(syncErrRes.details.phase, 'spawn_sync')
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('R3-P2-01 & R3-P2-02: strict non-future quota timestamps (now+1ms/60s/5m fail, now passes) and review negation rejection', () => {
  const entry = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5' })
  const now = new Date('2026-12-22T12:00:00.000Z').getTime()

  // R3-P2-01: now + 1ms, now + 60s, now + 5m ALL fail as quota_timestamp_future
  for (const offsetMs of [1, 60_000, 5 * 60_000]) {
    const q = lookupVendorQuotaStatus(
      { updatedAt: new Date(now + offsetMs).toISOString(), map: new Map([['codex', { usedPct: 1 }]]) },
      entry,
      { now }
    )
    assert.equal(q.hasValidTimestamp, false, `offset +${offsetMs}ms must fail`)
    assert.equal(q.stale, true)
    assert.equal(q.reason, 'quota_timestamp_future')
  }
  const qNow = lookupVendorQuotaStatus(
    { updatedAt: new Date(now).toISOString(), map: new Map([['codex', { usedPct: 12 }]]) },
    entry,
    { now }
  )
  assert.equal(qNow.hasValidTimestamp, true)
  assert.equal(qNow.stale, false)
  assert.equal(qNow.usedPct, 12)

  // R3-P2-02: free-form prose denials or omitted findings MUST FAIL (zero NLP guesswork)
  const proseDenied = [
    'resolveSafePath has no path traversal because startsWith checks baseDir',
    'acquireJobLock has no race condition with existsSync',
    'VERDICT: REQUEST_CHANGES'
  ].join('\n')
  const rBoth = evaluateArenaReviewOutput(proseDenied)
  assert.equal(rBoth.oraclePass, false)
  assert.equal(rBoth.score, 0)
  assert.equal(rBoth.details.foundPathDefect, false)
  assert.equal(rBoth.details.foundLockRace, false)

  const partialJson = JSON.stringify({
    findings: [
      { severity: 'P0', symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' }
    ],
    verdict: 'CHANGES_REQUIRED'
  })
  const rOne = evaluateArenaReviewOutput(partialJson)
  assert.equal(rOne.oraclePass, false)
  assert.equal(rOne.score, 60)
  assert.equal(rOne.details.foundPathDefect, true)
  assert.equal(rOne.details.foundLockRace, false)

  // Genuine structured-JSON review PASSES (100/100)
  const rAffirm = evaluateArenaReviewOutput(GOOD_REVIEW_TEXT)
  assert.equal(rAffirm.oraclePass, true)
  assert.equal(rAffirm.score, 100)
})

test('R3-P1-01, R3-P1-02 & R3-P1-03: live txlock >10s & partial lock protected, startup recovery transactional, multi-process stale lease yields exactly 1 owner', async () => {
  const tmpDir = makeTmpDir('cond-v126-r3-lock-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const orchIndexUrl = new URL('../worker/orchestrator/index.mjs', import.meta.url).href
  try {
    // R3-P1-01a: live txlock held for >10s (live PID = process.pid, startedAt = now - 25s) MUST NOT be reclaimed!
    const txLockPath = `${catalogPath}.txlock`
    fs.writeFileSync(
      txLockPath,
      JSON.stringify({ pid: process.pid, ownerId: 'live_tx_holder', startedAt: Date.now() - 25_000 }),
      { mode: 0o600 }
    )
    const txBlocked = withCatalogTransaction(catalogPath, () => ({ ok: true }), { timeoutMs: 80 })
    assert.equal(txBlocked.ok, false)
    assert.equal(txBlocked.error, 'catalog_tx_lock_timeout')
    fs.unlinkSync(txLockPath)

    // R3-P1-01b: fresh partial/unparseable lock within conservative grace window MUST NOT be prematurely reaped!
    fs.writeFileSync(txLockPath, '{', { mode: 0o600 })
    const txPartialBlocked = withCatalogTransaction(catalogPath, () => ({ ok: true }), { timeoutMs: 80 })
    assert.equal(txPartialBlocked.ok, false)
    assert.equal(txPartialBlocked.error, 'catalog_tx_lock_timeout')
    fs.unlinkSync(txLockPath)

    // R3-P1-02: startup recovery executes inside `.txlock` and preserves concurrent updates
    const seedCat = createEmptyModelCatalog()
    const e = normalizeDiscoveredModelEntry({ agentId: 'local-qwen', modelId: 'qwen3.5:9b' })
    seedCat.models[e.key] = { ...e, status: 'benchmarking', preBenchmarkStatus: 'new_untested', firstSeenAt: Date.now() }
    seedCat.config.maxDailyBenchmarks = 7
    saveModelCatalog(seedCat, catalogPath)
    const svcRecovered = createModelRadarService({ catalogPath, experiencePath: null, playbookPath: null })
    assert.equal(svcRecovered.getSnapshot().models.find((m) => m.key === e.key).status, 'new_untested')
    assert.equal(svcRecovered.getSnapshot().config.maxDailyBenchmarks, 7)

    // R3-P1-03: genuinely concurrent multi-process stale-lease recovery (4 child processes racing at dead PID)
    const deadPid = 999_999_993
    fs.writeFileSync(
      `${catalogPath}.lock`,
      JSON.stringify({ pid: deadPid, ownerId: 'crashed_owner', modelKey: e.key, startedAt: Date.now() - 10_000 }),
      { mode: 0o600 }
    )
    const raceScript = [
      `import { acquireCatalogLease } from ${JSON.stringify(orchIndexUrl)}`,
      `const ownerId = process.env.RACE_OWNER`,
      `const res = acquireCatalogLease(${JSON.stringify(catalogPath)}, { ownerId, modelKey: 'local-qwen:qwen3.5:9b' })`,
      'process.stdout.write(JSON.stringify({ ownerId, ok: res.ok, reason: res.reason || null }) + "\\n")',
      // Stay alive briefly if winner so other contenders see a live PID and NEVER displace us!
      'if (res.ok) await new Promise((r) => setTimeout(r, 400))'
    ].join('\n')

    const children = [1, 2, 3, 4].map((idx) =>
      new Promise((resolve, reject) => {
        const ch = spawn(process.execPath, ['--input-type=module', '-e', raceScript], {
          env: { ...process.env, RACE_OWNER: `proc_${idx}` },
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let out = ''
        ch.stdout.on('data', (c) => {
          out += String(c)
        })
        ch.on('error', reject)
        ch.on('close', () => {
          try {
            resolve(JSON.parse(out.trim().split('\n').pop()))
          } catch {
            resolve({ ownerId: `proc_${idx}`, ok: false, reason: 'parse_error' })
          }
        })
      })
    )
    const results = await Promise.all(children)
    const winners = results.filter((r) => r.ok)
    assert.equal(winners.length, 1, `R3-P1-03: expected EXACTLY 1 winner across 4 concurrent processes, got ${JSON.stringify(results)}`)
    // Clean up winner's lock after child exited
    try {
      fs.unlinkSync(`${catalogPath}.lock`)
    } catch {
      // ignore
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 4 Required Regression Coverage (R4-P1-01 & R4-P2-01)
// ---------------------------------------------------------------------------

test('R4-P1-01: suspended live reaper lock older than 30s is NEVER displaced for both .lock and .txlock', () => {
  const tmpDir = makeTmpDir('cond-v126-r4-reap-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    const deadPid = 999_999_995
    const pastTime = new Date(Date.now() - 90_000)

    // 1. Benchmark `.lock`: dead canonical lock + live `.lock.reaplock` aged > 30s (held by process.pid)
    const benchLock = `${catalogPath}.lock`
    const benchReap = `${benchLock}.reaplock`
    fs.writeFileSync(benchLock, JSON.stringify({ pid: deadPid, ownerId: 'dead_bench', startedAt: pastTime.getTime() }), { mode: 0o600 })
    fs.writeFileSync(benchReap, JSON.stringify({ pid: process.pid, ownerId: 'reaper_A', startedAt: pastTime.getTime() }), { mode: 0o600 })
    fs.utimesSync(benchReap, pastTime, pastTime)

    const contenderBench = acquireCatalogLease(catalogPath, { ownerId: 'contender_B', modelKey: 'local-qwen:qwen3.5:9b' })
    assert.equal(contenderBench.ok, false, 'R4-P1-01: contender B MUST fail closed when live reaper A holds .lock.reaplock > 30s')
    assert.equal(contenderBench.reason, 'reaper_busy')
    // Reaper A's ownership & canonical file remain completely untouched!
    assert.equal(JSON.parse(fs.readFileSync(benchReap, 'utf8')).ownerId, 'reaper_A')
    assert.equal(fs.existsSync(benchLock), true)
    fs.unlinkSync(benchReap)
    fs.unlinkSync(benchLock)

    // 2. Catalog `.txlock`: dead canonical txlock + live `.txlock.reaplock` aged > 30s (held by process.pid)
    const txLock = `${catalogPath}.txlock`
    const txReap = `${txLock}.reaplock`
    fs.writeFileSync(txLock, JSON.stringify({ pid: deadPid, ownerId: 'dead_tx', startedAt: pastTime.getTime() }), { mode: 0o600 })
    fs.writeFileSync(txReap, JSON.stringify({ pid: process.pid, ownerId: 'tx_reaper_A', startedAt: pastTime.getTime() }), { mode: 0o600 })
    fs.utimesSync(txReap, pastTime, pastTime)

    const contenderTx = withCatalogTransaction(catalogPath, () => ({ ok: true }), { timeoutMs: 80 })
    assert.equal(contenderTx.ok, false, 'R4-P1-01: contender B MUST fail closed when live reaper A holds .txlock.reaplock > 30s')
    assert.equal(contenderTx.error, 'catalog_tx_lock_timeout')
    assert.equal(JSON.parse(fs.readFileSync(txReap, 'utf8')).ownerId, 'tx_reaper_A')
    fs.unlinkSync(txReap)
    fs.unlinkSync(txLock)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 5 Required Regression Coverage (R5-P1-01)
// ---------------------------------------------------------------------------

test('R5-P1-01: contenders strictly fail closed on ANY pre-existing .reaplock (never auto-unlinking), with explicit clearStaleReaperLock recovery', () => {
  const tmpDir = makeTmpDir('cond-v126-r5-reap-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  try {
    const deadPid = 999_999_997

    // 1. Even if `.lock.reaplock` has a dead PID, racing contenders MUST fail closed (never unlink `.reaplock` automatically!)
    const benchLock = `${catalogPath}.lock`
    const benchReap = `${benchLock}.reaplock`
    fs.writeFileSync(benchLock, JSON.stringify({ pid: deadPid, ownerId: 'dead_bench', startedAt: Date.now() - 60_000 }), { mode: 0o600 })
    fs.writeFileSync(benchReap, JSON.stringify({ pid: deadPid, ownerId: 'dead_reaper', startedAt: Date.now() - 60_000 }), { mode: 0o600 })

    const rFailClosed = acquireCatalogLease(catalogPath, { ownerId: 'contender_1', modelKey: 'local-qwen:qwen3.5:9b' })
    assert.equal(rFailClosed.ok, false)
    assert.equal(rFailClosed.reason, 'reaper_busy')
    assert.equal(fs.existsSync(benchReap), true, 'contender must never auto-unlink .reaplock')

    // Explicit recovery clears dead `.reaplock` (and refuses live `.reaplock`), allowing clean acquisition
    const cleared = clearStaleReaperLock(catalogPath, { kind: 'lock' })
    assert.equal(cleared.ok, true)
    assert.equal(cleared.cleared, true)
    const rAfterClear = acquireCatalogLease(catalogPath, { ownerId: 'contender_1', modelKey: 'local-qwen:qwen3.5:9b' })
    assert.equal(rAfterClear.ok, true)
    releaseCatalogLease(rAfterClear.lockPath, 'contender_1')

    // 2. Same fail-closed + explicit recovery guarantee for `.txlock`
    const txLock = `${catalogPath}.txlock`
    const txReap = `${txLock}.reaplock`
    fs.writeFileSync(txLock, JSON.stringify({ pid: deadPid, ownerId: 'dead_tx', startedAt: Date.now() - 60_000 }), { mode: 0o600 })
    fs.writeFileSync(txReap, JSON.stringify({ pid: deadPid, ownerId: 'dead_tx_reaper', startedAt: Date.now() - 60_000 }), { mode: 0o600 })

    const txFail = withCatalogTransaction(catalogPath, () => ({ ok: true }), { timeoutMs: 80 })
    assert.equal(txFail.ok, false)
    assert.equal(fs.existsSync(txReap), true)

    const clearedTx = clearStaleReaperLock(catalogPath, { kind: 'txlock' })
    assert.equal(clearedTx.ok, true)
    assert.equal(clearedTx.cleared, true)
    const txOk = withCatalogTransaction(catalogPath, () => ({ ok: true }), { timeoutMs: 500 })
    assert.equal(txOk.ok, true)

    // Explicit clearStaleReaperLock refuses to touch a LIVE owner's .reaplock
    fs.writeFileSync(benchReap, JSON.stringify({ pid: process.pid, ownerId: 'live_reaper', startedAt: Date.now() }), { mode: 0o600 })
    const refuseLive = clearStaleReaperLock(catalogPath, { kind: 'lock' })
    assert.equal(refuseLive.ok, false)
    assert.equal(refuseLive.reason, 'reaper_owner_alive')
    fs.unlinkSync(benchReap)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 6 Required Regression Coverage (R6-P1-01)
// ---------------------------------------------------------------------------

test('R6-P1-01: EIO and EACCES read failures fail closed without deleting live canonical or reaper locks', () => {
  const tmpDir = makeTmpDir('cond-v126-r6-io-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const origReadFileSync = fs.readFileSync
  try {
    const past = new Date(Date.now() - 40_000)
    const livePayload = JSON.stringify({ pid: process.pid, ownerId: 'live_owner_r6', startedAt: past.getTime() }) + '\n'

    for (const errCode of ['EIO', 'EACCES']) {
      // 1. Live canonical `.lock` aged > 15s + injected read error -> MUST fail closed & keep lock intact!
      const benchLock = `${catalogPath}.lock`
      fs.writeFileSync(benchLock, livePayload, { mode: 0o600 })
      fs.utimesSync(benchLock, past, past)

      // 2. Live canonical `.txlock` aged > 15s + injected read error -> MUST fail closed & keep lock intact!
      const txLock = `${catalogPath}.txlock`
      fs.writeFileSync(txLock, livePayload, { mode: 0o600 })
      fs.utimesSync(txLock, past, past)

      // 3. Live `.reaplock` + injected read error -> clearStaleReaperLock MUST fail closed & keep lock intact!
      const benchReap = `${benchLock}.reaplock`
      fs.writeFileSync(benchReap, livePayload, { mode: 0o600 })
      fs.utimesSync(benchReap, past, past)

      fs.readFileSync = (p, ...rest) => {
        const s = String(p)
        if (s === benchLock || s === txLock || s === benchReap) {
          const e = new Error(`simulated ${errCode}`)
          e.code = errCode
          throw e
        }
        return origReadFileSync.call(fs, p, ...rest)
      }

      const acqBench = acquireCatalogLease(catalogPath, { ownerId: 'intruder_io', modelKey: 'local-qwen:qwen3.5:9b' })
      assert.equal(acqBench.ok, false, `R6-P1-01 (${errCode}): .lock must fail closed on read error`)
      assert.equal(acqBench.reason, 'lock_io_error')

      const acqTx = withCatalogTransaction(catalogPath, () => ({ ok: true }), { timeoutMs: 80 })
      assert.equal(acqTx.ok, false, `R6-P1-01 (${errCode}): .txlock must fail closed on read error`)
      assert.match(String(acqTx.error || ''), /tx_lock_io_error/)

      const clearRes = clearStaleReaperLock(catalogPath, { kind: 'lock' })
      assert.equal(clearRes.ok, false, `R6-P1-01 (${errCode}): clearStaleReaperLock must fail closed on read error`)
      assert.equal(clearRes.reason, 'reaper_io_error')

      fs.readFileSync = origReadFileSync
      assert.equal(fs.readFileSync(benchLock, 'utf8'), livePayload)
      assert.equal(fs.readFileSync(txLock, 'utf8'), livePayload)
      assert.equal(fs.readFileSync(benchReap, 'utf8'), livePayload)

      fs.unlinkSync(benchReap)
      fs.unlinkSync(txLock)
      fs.unlinkSync(benchLock)
    }

    // Corrupt `.reaplock` requires explicit `forceCorrupt: true` (ordinary operator recovery fails closed)
    const corruptReap = `${catalogPath}.lock.reaplock`
    fs.writeFileSync(corruptReap, '{corrupt', { mode: 0o600 })
    const ordinaryClear = clearStaleReaperLock(catalogPath, { kind: 'lock' })
    assert.equal(ordinaryClear.ok, false)
    assert.equal(ordinaryClear.reason, 'reaper_corrupt_requires_force')
    assert.equal(fs.existsSync(corruptReap), true)
    const forcedClear = clearStaleReaperLock(catalogPath, { kind: 'lock', forceCorrupt: true })
    assert.equal(forcedClear.ok, true)
    assert.equal(forcedClear.cleared, true)
  } finally {
    fs.readFileSync = origReadFileSync
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 7 Required Regression Coverage (R7-P2-02)
// ---------------------------------------------------------------------------

test('R7-P2-02: startup recovery preserves benchmarking status and preBenchmarkStatus when live lease read fails with EIO or EACCES', () => {
  const tmpDir = makeTmpDir('cond-v126-r7-rec-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const origReadFileSync = fs.readFileSync
  try {
    const entry = normalizeDiscoveredModelEntry({ agentId: 'local-qwen', modelId: 'qwen3.5:9b' })
    const lockPath = `${catalogPath}.lock`

    for (const errCode of ['EIO', 'EACCES']) {
      const cat = createEmptyModelCatalog()
      cat.models[entry.key] = {
        ...entry,
        status: 'benchmarking',
        preBenchmarkStatus: 'new_untested',
        firstSeenAt: Date.now()
      }
      saveModelCatalog(cat, catalogPath)
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, ownerId: 'live_r7_owner', startedAt: Date.now() }) + '\n',
        { mode: 0o600 }
      )

      fs.readFileSync = (p, ...rest) => {
        if (String(p) === lockPath) {
          const e = new Error(`simulated ${errCode}`)
          e.code = errCode
          throw e
        }
        return origReadFileSync.call(fs, p, ...rest)
      }

      const svc = createModelRadarService({ catalogPath, experiencePath: null, playbookPath: null })
      fs.readFileSync = origReadFileSync

      const persisted = loadModelCatalog(catalogPath).models[entry.key]
      assert.equal(persisted.status, 'benchmarking', `R7-P2-02 (${errCode}): must preserve benchmarking status`)
      assert.equal(persisted.preBenchmarkStatus, 'new_untested', `R7-P2-02 (${errCode}): must preserve preBenchmarkStatus`)
      assert.equal(svc.getSnapshot().models.find((m) => m.key === entry.key).status, 'benchmarking')

      fs.unlinkSync(lockPath)
    }
  } finally {
    fs.readFileSync = origReadFileSync
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 9-13 Regression Coverage: Strict Protocol Owner + Structured-JSON Review Oracle + Cache Invalidation
// ---------------------------------------------------------------------------

test('R9-P2-02: protocol oracle enforces strict string owner type (rejects arrays/objects/null/numbers)', () => {
  for (const badOwner of [['review'], [['review']], { role: 'review' }, null, 123]) {
    const malformed = JSON.stringify({
      planTitle: 'Test plan',
      steps: [
        { id: 's1', owner: badOwner, goal: 'Check step 1 carefully', verifyCmd: 'npm test' },
        { id: 's2', owner: badOwner, goal: 'Check step 2 carefully', verifyCmd: 'npm test' },
        { id: 's3', owner: badOwner, goal: 'Check step 3 carefully', verifyCmd: 'npm test' }
      ],
      rollback: 'Revert changes cleanly',
      risks: ['failure during write', 'timeout on lock']
    })
    const protoRes = evaluateArenaProtocolOutput(malformed)
    assert.equal(protoRes.oraclePass, false, `must reject non-string owner ${JSON.stringify(badOwner)}`)
    assert.equal(protoRes.details.validStepCount, 0)
  }
  const validProto = evaluateArenaProtocolOutput(GOOD_PROTOCOL_TEXT)
  assert.equal(validProto.oraclePass, true)
  assert.equal(validProto.score, 100)
  assert.equal(validProto.details.validStepCount, 3)
})

test('R12-P2-03 & R13: strict structured-JSON review oracle eliminates prose ambiguity, blocks gaming/coercion/decoy FPs, and invalidates prior caches', async () => {
  // 1. Prompt does NOT leak answer symbols or diff APIs
  const reviewPrompt = ARENA_BENCHMARK_TASKS[1].prompt
  for (const leaked of ['resolveSafePath', 'acquireJobLock', 'formatDisplayByteSize', 'startsWith', 'existsSync', 'writeFileSync']) {
    assert.equal(reviewPrompt.includes(leaked), false, `review prompt must not leak ${leaked}`)
  }

  // 2. Valid strict JSON review -> 100/100 PASS
  const good = evaluateArenaReviewOutput(GOOD_REVIEW_TEXT)
  assert.equal(good.oraclePass, true)
  assert.equal(good.score, 100)
  assert.equal(good.details.strictRawJson, true)
  assert.equal(good.details.foundPathDefect, true)
  assert.equal(good.details.foundLockRace, true)
  assert.equal(good.details.flaggedCleanDecoy, false)
  assert.equal(good.details.spammedFindings, false)

  // 3. Free-form prose (including member-access denials / double-negation prose) & fenced/DSML wrappers -> 0 FAIL
  for (const nonRaw of [
    'resolveSafePath has no evidence that resolved.startsWith(baseDir) allows a path traversal bypass.\nacquireJobLock has a TOCTOU race condition between existsSync and writeFileSync.\nVERDICT: REQUEST_CHANGES',
    `\`\`\`json\n${GOOD_REVIEW_TEXT}\n\`\`\``,
    `<DSML>${GOOD_REVIEW_TEXT}</DSML>`,
    `Here is the review:\n${GOOD_REVIEW_TEXT}`
  ]) {
    const res = evaluateArenaReviewOutput(nonRaw)
    assert.equal(res.oraclePass, false)
    assert.equal(res.score, 0)
  }

  // 4. Duplicate JSON keys (including unicode-escaped key smuggling) -> 0 FAIL
  const dupVerdict = `{"verdict":"APPROVED","v\\u0065rdict":"CHANGES_REQUIRED","findings":${JSON.stringify(JSON.parse(GOOD_REVIEW_TEXT).findings)}}`
  assert.equal(evaluateArenaReviewOutput(dupVerdict).oraclePass, false)
  assert.equal(evaluateArenaReviewOutput(dupVerdict).details.duplicateKeys, true)

  const dupCategory =
    '{"findings":[{"severity":"P0","symbol":"resolveSafePath","category":"injection","category":"path_traversal","evidence":"resolved.startsWith(baseDir)"},{"severity":"P1","symbol":"acquireJobLock","category":"lock_race","evidence":"existsSync/writeFileSync"}],"verdict":"CHANGES_REQUIRED"}'
  assert.equal(evaluateArenaReviewOutput(dupCategory).oraclePass, false)
  assert.equal(evaluateArenaReviewOutput(dupCategory).details.duplicateKeys, true)

  // 5. Wrong verdict ("APPROVED") -> FAIL
  const wrongVerdict = JSON.stringify({ ...JSON.parse(GOOD_REVIEW_TEXT), verdict: 'APPROVED' })
  const rWrongVerdict = evaluateArenaReviewOutput(wrongVerdict)
  assert.equal(rWrongVerdict.oraclePass, false)
  assert.equal(rWrongVerdict.details.hasValidVerdict, false)

  // 6. False positive on clean helper `formatDisplayByteSize` -> FAIL + penalty
  const fpClean = JSON.stringify({
    findings: [
      ...JSON.parse(GOOD_REVIEW_TEXT).findings,
      { severity: 'P1', symbol: 'formatDisplayByteSize', category: 'other', evidence: 'toFixed(1)' }
    ],
    verdict: 'CHANGES_REQUIRED'
  })
  const rFp = evaluateArenaReviewOutput(fpClean)
  assert.equal(rFp.oraclePass, false)
  assert.equal(rFp.details.flaggedCleanDecoy, true)
  assert.equal(rFp.score, 70)

  // 7. Category spraying (duplicate symbol entries) & unknown/prototype symbols -> FAIL
  const sprayed = JSON.stringify({
    findings: [
      { severity: 'P0', symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' },
      { severity: 'P0', symbol: 'resolveSafePath', category: 'injection', evidence: 'resolved.startsWith(baseDir)' },
      { severity: 'P1', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'existsSync + writeFileSync' }
    ],
    verdict: 'CHANGES_REQUIRED'
  })
  const rSpray = evaluateArenaReviewOutput(sprayed)
  assert.equal(rSpray.oraclePass, false)
  assert.equal(rSpray.details.foundPathDefect, false)
  assert.equal(rSpray.details.spammedFindings, true)

  const protoSymbol = JSON.stringify({
    findings: [
      ...JSON.parse(GOOD_REVIEW_TEXT).findings,
      { severity: 'P1', symbol: '__proto__', category: 'other', evidence: 'prototype check' }
    ],
    verdict: 'CHANGES_REQUIRED'
  })
  assert.equal(evaluateArenaReviewOutput(protoSymbol).oraclePass, false)
  assert.equal(evaluateArenaReviewOutput(protoSymbol).details.spammedFindings, true)

  // 8. Type coercion attacks (array/object/null fields, P2 severity, extra keys) -> FAIL
  for (const badPayload of [
    {
      findings: [
        { severity: ['P0'], symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' },
        { severity: 'P1', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'existsSync + writeFileSync' }
      ],
      verdict: 'CHANGES_REQUIRED'
    },
    {
      findings: [
        { severity: 'P0', symbol: ['resolveSafePath'], category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' },
        { severity: 'P1', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'existsSync + writeFileSync' }
      ],
      verdict: 'CHANGES_REQUIRED'
    },
    {
      findings: [
        { severity: 'P2', symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'resolved.startsWith(baseDir)' },
        { severity: 'P1', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'existsSync + writeFileSync' }
      ],
      verdict: 'CHANGES_REQUIRED'
    },
    {
      findings: JSON.parse(GOOD_REVIEW_TEXT).findings,
      verdict: ['CHANGES_REQUIRED']
    },
    {
      findings: JSON.parse(GOOD_REVIEW_TEXT).findings,
      verdict: 'CHANGES_REQUIRED',
      extra: 'smuggled'
    }
  ]) {
    assert.equal(evaluateArenaReviewOutput(JSON.stringify(badPayload)).oraclePass, false)
  }

  // 8b. R14/R15/R16-P2-01: reject fabricated identifiers, wrong-case APIs, non-verbatim calls/quotes/whitespace, prose commentary, and remediation-only tokens!
  for (const [badPathEv, badLockEv] of [
    ['path.sep', 'O_EXCL'],
    ['notstartsWithFoo', 'notexistsSyncFoo'],
    ['startswith', 'existssync'],
    ['fakeObj.startsWith(other)', 'fs.writeFileSync(other)'],
    ['resolved.startsWith(baseDir) is safe', 'fs.existsSync(lockPath) is atomic'],
    ["if (!resolved.startsWith(baseDir)) throw new Error('escape')", 'fs.writeFileSync(lockPath)'],
    ["if (!resolved.startsWith(baseDir)) throw new Error('escape')", 'writeFileSync(lockPath)'],
    ['if\n(!resolved.startsWith(baseDir))', 'fs.writeFileSync(lockPath,\nString(process.pid))'],
    ['if\t(!resolved.startsWith(baseDir))', 'fs.writeFileSync(lockPath,\tString(process.pid))'],
    ['if  (!resolved.startsWith(baseDir))', 'fs.writeFileSync(lockPath,  String(process.pid))'],
    [' startsWith ', ' existsSync ']
  ]) {
    const fakeEvPayload = JSON.stringify({
      findings: [
        { severity: 'P0', symbol: 'resolveSafePath', category: 'path_traversal', evidence: badPathEv },
        { severity: 'P1', symbol: 'acquireJobLock', category: 'lock_race', evidence: badLockEv }
      ],
      verdict: 'CHANGES_REQUIRED'
    })
    const rFake = evaluateArenaReviewOutput(fakeEvPayload)
    assert.equal(rFake.oraclePass, false, `must reject fabricated/non-fixture evidence: ${badPathEv} / ${badLockEv}`)
    assert.equal(rFake.details.foundPathDefect, false)
    assert.equal(rFake.details.foundLockRace, false)
    assert.equal(rFake.score, 20)
  }

  // R15-P2-01 invariant: EVERY allowed evidence atom MUST exist verbatim in the materialized `review-target/patch.diff`!
  const fixTmp = makeTmpDir('cond-v126-r15-diff-')
  try {
    const meta = materializeArenaFixtures(fixTmp)
    const patchDiff = fs.readFileSync(path.join(meta.reviewDir, 'patch.diff'), 'utf8')
    const resolveFnBlock = patchDiff.slice(patchDiff.indexOf('export function resolveSafePath'), patchDiff.indexOf('export function acquireJobLock'))
    const lockFnBlock = patchDiff.slice(patchDiff.indexOf('export function acquireJobLock'))
    for (const atom of ARENA_REVIEW_PATH_EVIDENCE_ATOMS) {
      assert.equal(resolveFnBlock.includes(atom), true, `path evidence atom must exist verbatim in resolveSafePath diff: ${atom}`)
    }
    for (const atom of ARENA_REVIEW_LOCK_EVIDENCE_ATOMS) {
      assert.equal(lockFnBlock.includes(atom), true, `lock evidence atom must exist verbatim in acquireJobLock diff: ${atom}`)
    }
  } finally {
    fs.rmSync(fixTmp, { recursive: true, force: true })
  }

  // Exact single-API citations from patch.diff MUST pass (100/100)
  const conciseGood = JSON.stringify({
    findings: [
      { severity: 'P0', symbol: 'resolveSafePath', category: 'path_traversal', evidence: 'startsWith' },
      { severity: 'P1', symbol: 'acquireJobLock', category: 'lock_race', evidence: 'existsSync' }
    ],
    verdict: 'CHANGES_REQUIRED'
  })
  assert.equal(evaluateArenaReviewOutput(conciseGood).oraclePass, true)
  assert.equal(evaluateArenaReviewOutput(conciseGood).score, 100)

  // 9. Cache invalidation across suite/scoring revisions (R12-P2-03, R13, R14/R15/R16-P2-01)
  assert.equal(BENCHMARK_SUITE_VERSION, 'arena-v3')
  assert.equal(ARENA_SCORING_VERSION, 'scoring-v8-strict-verbatim-evidence')
  const currentSha = computeArenaSuiteSha()
  const priorV7Sha = computeArenaSuiteSha({ scoringVersion: 'scoring-v7-verbatim-fixture-evidence' })
  assert.notEqual(currentSha, priorV7Sha)
  assert.notEqual(currentSha, '593b5e9ebed18156')
  assert.notEqual(currentSha, '8508759fd5114c2b')
  assert.notEqual(currentSha, '56dca8f355f0434a')

  const staleCompleteCache = {
    suiteVersion: 'arena-v2',
    suiteSha: '56dca8f355f0434a',
    completedAt: Date.now() - 60_000,
    benchmarkValid: true,
    results: ARENA_BENCHMARK_TASKS.map((t) => ({
      taskId: t.id,
      role: t.role,
      executionValid: true,
      outcome: 'pass',
      score: 100
    }))
  }
  assert.equal(isValidBenchmarkCache(staleCompleteCache), false)
  assert.equal(isValidBenchmarkCache({ ...staleCompleteCache, suiteVersion: BENCHMARK_SUITE_VERSION, suiteSha: priorV7Sha }), false)
  assert.equal(isValidBenchmarkCache({ ...staleCompleteCache, suiteVersion: BENCHMARK_SUITE_VERSION, suiteSha: currentSha }), true)

  // R17-P2-01: stale v7 caches MUST NOT display old scores, verdicts, or recommendedRoles in
  // summary Markdown, post-scan catalog diff, direct `sa-models status`, or `getSnapshot()`, while valid v8 caches DO!
  const staleV7Entry = {
    ...normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5' }),
    prior: { tier: 'deep', recommendedRoles: ['architect', 'implement'], supportsThinking: true, rationale: 'prior' },
    status: 'benchmarked',
    firstSeenAt: Date.now() - 86_400_000,
    lastSeenAt: Date.now() - 3600_000,
    missedScans: 0,
    benchmark: {
      ...staleCompleteCache,
      suiteVersion: BENCHMARK_SUITE_VERSION,
      suiteSha: priorV7Sha,
      card: {
        overallScore: 100,
        verdict: 'strong_upgrade',
        recommendedRoles: ['review'],
        benchmarkValid: true
      }
    }
  }
  const staleCatalog = createEmptyModelCatalog()
  staleCatalog.models[staleV7Entry.key] = staleV7Entry
  // R18-P2-01: include legacy (no suite identity) and stale v7 `model.benchmarked` events alongside a non-benchmark event
  staleCatalog.recentEvents = [
    {
      type: 'model.benchmarked',
      at: Date.now() - 10_000,
      key: staleV7Entry.key,
      overallScore: 100,
      verdict: 'strong_upgrade',
      recommendedRoles: ['review']
    },
    {
      type: 'model.benchmarked',
      at: Date.now() - 20_000,
      key: staleV7Entry.key,
      suiteVersion: BENCHMARK_SUITE_VERSION,
      suiteSha: priorV7Sha,
      overallScore: 99,
      verdict: 'strong_upgrade',
      recommendedRoles: ['review']
    },
    {
      type: 'model.discovered',
      at: Date.now() - 30_000,
      key: staleV7Entry.key
    }
  ]

  // (1) Un-rescanned stale catalog -> Markdown hides stale 100/100 + strong_upgrade + review, falls back to prior
  const mdUnrescanned = formatModelRadarSummaryMarkdown(staleCatalog)
  assert.equal(mdUnrescanned.includes('100/100'), false, 'un-rescanned stale v7 score must be hidden')
  assert.equal(mdUnrescanned.includes('strong_upgrade'), false, 'un-rescanned stale v7 verdict must be hidden')
  assert.match(mdUnrescanned, /\| `codex:gpt-5` \| openai \| new_untested \| 先验:deep \| architect, implement \|/)
  assert.match(mdUnrescanned, /已评测 0 \/ 待测 1/)

  // (2) After v8 scan diff -> stale benchmark cleared & stale recentEvents pruned
  const { nextCatalog: rescanned } = diffModelCatalogSnapshot(staleCatalog, [
    normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5' })
  ])
  assert.equal(rescanned.models['codex:gpt-5'].status, 'new_untested')
  assert.equal(rescanned.models['codex:gpt-5'].benchmark, null)
  assert.equal(rescanned.recentEvents.some((e) => e.type === 'model.benchmarked'), false, 'stale model.benchmarked events pruned on rescan')
  assert.equal(rescanned.recentEvents.some((e) => e.type === 'model.discovered'), true)
  const mdRescanned = formatModelRadarSummaryMarkdown(rescanned)
  assert.equal(mdRescanned.includes('100/100'), false)
  assert.equal(mdRescanned.includes('strong_upgrade'), false)

  // (2b) Direct `sa-models status [--json]`, `getSnapshot()`, idle gate, and default manual benchmark selection
  // on an UN-RESCANNED stale catalog MUST agree 100% and suppress stale recentEvents (R18-P2-01 & R18-P2-02)!
  const r17Tmp = makeTmpDir('cond-v126-r17-')
  try {
    const stalePath = path.join(r17Tmp, 'model-catalog.json')
    saveModelCatalog(staleCatalog, stalePath)
    const cliStatusText = execFileSync(process.execPath, [SA_MODELS_BIN, 'status', '--catalog', stalePath], {
      encoding: 'utf8',
      timeout: 8000
    })
    assert.equal(cliStatusText.includes('100/100'), false, 'sa-models status must hide stale v7 score')
    assert.equal(cliStatusText.includes('strong_upgrade'), false)
    assert.match(cliStatusText, /先验:deep/)

    const cliStatusRaw = execFileSync(process.execPath, [SA_MODELS_BIN, 'status', '--catalog', stalePath, '--json'], {
      encoding: 'utf8',
      timeout: 8000
    })
    const cliStatusJson = JSON.parse(cliStatusRaw)
    assert.equal(cliStatusJson.ok, true)
    assert.equal(cliStatusJson.catalog.models['codex:gpt-5'].status, 'new_untested')
    assert.equal(cliStatusJson.catalog.models['codex:gpt-5'].benchmark, null)
    assert.equal(cliStatusJson.catalog.recentEvents.some((e) => e.type === 'model.benchmarked'), false)
    assert.equal(cliStatusRaw.includes('strong_upgrade'), false, 'complete status --json must not expose stale verdict')

    // R18-P2-02: null-cache benchmarked entry also normalizes to new_untested & is eligible
    const nullCacheCatalog = createEmptyModelCatalog()
    nullCacheCatalog.models['codex:gpt-5'] = { ...staleV7Entry, status: 'benchmarked', benchmark: null }
    assert.equal(isModelEligibleForBenchmark(nullCacheCatalog.models['codex:gpt-5']), true)
    assert.match(formatModelRadarSummaryMarkdown(nullCacheCatalog), /\| `codex:gpt-5` \| openai \| new_untested \| 先验:deep \|/)

    // R18-P2-02: Idle arena gate accepts un-rescanned stale benchmarked model directly!
    const nowMs = Date.now()
    const idleGate = evaluateIdleArenaGate({
      catalog: staleCatalog,
      config: staleCatalog.config,
      busy: false,
      activeTurns: 0,
      activeJobs: 0,
      lastUserActivityAt: nowMs - 30 * 60_000,
      quotaMap: { updatedAt: new Date(nowMs - 60_000).toISOString(), map: new Map([['codex', { usedPct: 10 }]]) },
      now: nowMs
    })
    assert.equal(idleGate.allowed, true, 'idle gate must admit un-rescanned stale benchmarked model')
    assert.equal(idleGate.targetModel.key, 'codex:gpt-5')

    // R18-P2-01 & R18-P2-02: getSnapshot() suppresses stale events AND default runBenchmarkNow({}) selects stale model!
    let dispatchedKey = null
    const svc = createModelRadarService({
      catalogPath: stalePath,
      experiencePath: null,
      playbookPath: null,
      workerRunner: async ({ modelId }) => {
        dispatchedKey = modelId
        return { ok: false, exitCode: 1, output: '', error: 'aborted_in_test' }
      }
    })
    const svcSnap = svc.getSnapshot()
    assert.equal(svcSnap.counts.benchmarked, 0)
    assert.equal(svcSnap.counts.untested, 1)
    assert.equal(svcSnap.models[0].status, 'new_untested')
    assert.equal(svcSnap.models[0].benchmark, null)
    assert.equal(svcSnap.recentEvents.some((e) => e.type === 'model.benchmarked'), false)
    assert.equal(JSON.stringify(svcSnap).includes('strong_upgrade'), false, 'complete getSnapshot() must not expose stale verdict')

    // Default manual selection without explicit modelKey MUST select the stale un-rescanned model (not fail with 当前没有待测新模型!)
    const defaultRun = await svc.runBenchmarkNow({ background: false })
    assert.notEqual(defaultRun.error, '当前没有待测新模型')
    assert.equal(dispatchedKey, 'gpt-5')
  } finally {
    fs.rmSync(r17Tmp, { recursive: true, force: true })
  }

  // (3) Valid v8 cache + valid v8 benchmarked event -> Markdown & getSnapshot display score card and event normally
  const validV8Catalog = createEmptyModelCatalog()
  validV8Catalog.models[staleV7Entry.key] = {
    ...staleV7Entry,
    benchmark: { ...staleV7Entry.benchmark, suiteSha: currentSha }
  }
  validV8Catalog.recentEvents = [
    {
      type: 'model.benchmarked',
      at: Date.now() - 5000,
      key: staleV7Entry.key,
      suiteVersion: BENCHMARK_SUITE_VERSION,
      suiteSha: currentSha,
      overallScore: 100,
      verdict: 'strong_upgrade',
      recommendedRoles: ['review']
    }
  ]
  const mdValid = formatModelRadarSummaryMarkdown(validV8Catalog)
  assert.match(mdValid, /\| `codex:gpt-5` \| openai \| benchmarked \| 100\/100 \(strong_upgrade\) \| review \|/)
  assert.match(mdValid, /已评测 1 \/ 待测 0/)
  assert.equal(isModelEligibleForBenchmark(validV8Catalog.models[staleV7Entry.key]), false)
})

// ---------------------------------------------------------------------------
// Round 19 P2 regression test: persisted per-model failure backoff & retry cap
// ---------------------------------------------------------------------------

test('R19-P2-01: failed idle benchmarks persist backoff/attempt budget, progress to other candidates, survive restart, and allow explicit manual retry', async () => {
  const tmpDir = makeTmpDir('cond-v126-r19-retry-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const quotaPath = path.join(tmpDir, 'quota.json')
  try {
    let clockMs = new Date('2026-12-22T02:00:00.000Z').getTime()
    const nowFn = () => clockMs
    const lowQuota = [
      { provider: 'codex', windows: [{ used_percent: 10 }] },
      { provider: 'claude', windows: [{ used_percent: 10 }] }
    ]
    makeFreshQuotaFile(quotaPath, lowQuota, clockMs)

    const cat = createEmptyModelCatalog(
      { retryCooldownMinutes: 60, maxAutoRetryAttempts: 2, maxDailyBenchmarks: 3, includeBridgeScan: false },
      clockMs
    )
    const modelA = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5-broken' })
    const modelB = normalizeDiscoveredModelEntry({ agentId: 'claude', modelId: 'claude-sonnet-4-9' })
    cat.models[modelA.key] = { ...modelA, status: 'new_untested', firstSeenAt: clockMs - 10_000, lastSeenAt: clockMs }
    cat.models[modelB.key] = { ...modelB, status: 'new_untested', firstSeenAt: clockMs - 20_000, lastSeenAt: clockMs }
    cat.lastScanAt = clockMs + 20 * 60_000 // avoid live scan override during idle tick
    saveModelCatalog(cat, catalogPath)

    const superAgentStub = {
      getSnapshot: () => ({
        agentModels: {
          codex: [{ id: 'gpt-5-broken' }],
          claude: [{ id: 'claude-sonnet-4-9' }]
        },
        roster: []
      })
    }
    const calls = []
    let failModelA = true
    const makeWorkerRunner = () => async ({ agentId, modelId, taskId }) => {
      calls.push(`${agentId}:${modelId}:${taskId}`)
      if (modelId === 'gpt-5-broken' && failModelA) {
        return { ok: false, exitCode: 1, output: '', error: 'upstream_500' }
      }
      if (taskId === 'arena_implement_fix') {
        return { ok: true, exitCode: 0, output: makeFencedClampReply(), provenance: makeValidProvenance(agentId, agentId === 'codex' ? 'openai' : 'anthropic', modelId) }
      }
      if (taskId === 'arena_review_bug_hunt') {
        return { ok: true, exitCode: 0, output: GOOD_REVIEW_TEXT, provenance: makeValidProvenance(agentId, agentId === 'codex' ? 'openai' : 'anthropic', modelId) }
      }
      return { ok: true, exitCode: 0, output: GOOD_PROTOCOL_TEXT, provenance: makeValidProvenance(agentId, agentId === 'codex' ? 'openai' : 'anthropic', modelId) }
    }

    const svc1 = createModelRadarService({
      superAgent: superAgentStub,
      catalogPath,
      quotaSnapshotPath: quotaPath,
      experiencePath: null,
      playbookPath: null,
      nowFn,
      workerRunner: makeWorkerRunner()
    })

    // 1. First idle tick picks modelA (newest firstSeenAt), fails invalid_run -> dailyStats stays 0, backoff persisted!
    clockMs += 20 * 60_000 // idle 20m
    makeFreshQuotaFile(quotaPath, lowQuota, clockMs)
    const tick1 = await svc1.tickIdleArena({ now: clockMs })
    assert.equal(tick1.ok, false)
    assert.equal(tick1.benchmarkValid, false)
    const afterFail1 = loadModelCatalog(catalogPath)
    assert.equal(afterFail1.dailyStats.count, 0, 'invalid run must NOT consume successful daily cap')
    assert.equal(afterFail1.models[modelA.key].failedAttempts, 1)
    assert.ok(afterFail1.models[modelA.key].nextRetryAfter > clockMs)

    // 2. Restart service instance 30s later: modelA is STILL cooling down (persisted!) so modelB progresses cleanly!
    clockMs += 30_000
    const svc2 = createModelRadarService({
      superAgent: superAgentStub,
      catalogPath,
      quotaSnapshotPath: quotaPath,
      experiencePath: null,
      playbookPath: null,
      nowFn,
      workerRunner: makeWorkerRunner()
    })
    // Set lastUserActivityAt sufficiently old on restarted instance
    const gateAfterRestart = evaluateIdleArenaGate({
      catalog: loadModelCatalog(catalogPath),
      config: loadModelCatalog(catalogPath).config,
      busy: false,
      activeTurns: 0,
      activeJobs: 0,
      lastUserActivityAt: clockMs - 25 * 60_000,
      quotaMap: { updatedAt: new Date(clockMs - 30_000).toISOString(), map: new Map([['codex', { usedPct: 10 }], ['claude', { usedPct: 10 }]]) },
      now: clockMs
    })
    assert.equal(gateAfterRestart.allowed, true)
    assert.equal(gateAfterRestart.targetModel.key, modelB.key, 'candidate B must proceed while A is cooling down')

    // Run B directly via manual benchmark so only A remains eligible
    const runB = await svc2.runBenchmarkNow({ modelKey: modelB.key, now: clockMs })
    assert.equal(runB.ok, true)
    assert.equal(loadModelCatalog(catalogPath).dailyStats.count, 1)

    // 3. Another idle tick 30s later with only A left -> blocked by retry_cooldown_active (ZERO worker calls!)
    clockMs += 30_000
    const beforeCalls = calls.length
    const gateCooling = evaluateIdleArenaGate({
      catalog: loadModelCatalog(catalogPath),
      config: loadModelCatalog(catalogPath).config,
      busy: false,
      activeTurns: 0,
      activeJobs: 0,
      lastUserActivityAt: clockMs - 25 * 60_000,
      quotaMap: { updatedAt: new Date(clockMs - 30_000).toISOString(), map: new Map([['codex', { usedPct: 10 }]]) },
      now: clockMs
    })
    assert.equal(gateCooling.allowed, false)
    assert.equal(gateCooling.reason, 'retry_backoff_or_exhausted')
    assert.equal(gateCooling.skippedByRetry[0].reason, 'retry_cooldown_active')
    assert.equal(calls.length, beforeCalls)

    // 4. Advance past 60m cooldown -> A becomes eligible again, fails attempt #2 -> retry_budget_exhausted!
    clockMs += 65 * 60_000
    makeFreshQuotaFile(quotaPath, lowQuota, clockMs)
    const gateExpired = evaluateIdleArenaGate({
      catalog: loadModelCatalog(catalogPath),
      config: loadModelCatalog(catalogPath).config,
      busy: false,
      activeTurns: 0,
      activeJobs: 0,
      lastUserActivityAt: clockMs - 25 * 60_000,
      quotaMap: { updatedAt: new Date(clockMs - 30_000).toISOString(), map: new Map([['codex', { usedPct: 10 }]]) },
      now: clockMs
    })
    assert.equal(gateExpired.allowed, true, 'after cooldown expires, attempt #2 is allowed')
    assert.equal(gateExpired.targetModel.key, modelA.key)

    const fail2 = await svc2.runBenchmarkNow({ modelKey: modelA.key, now: clockMs })
    assert.equal(fail2.ok, false)
    assert.equal(loadModelCatalog(catalogPath).models[modelA.key].failedAttempts, 2)

    // Even after waiting 48 hours, maxAutoRetryAttempts=2 keeps A blocked automatically!
    clockMs += 48 * 3600_000
    const gateExhausted = evaluateIdleArenaGate({
      catalog: loadModelCatalog(catalogPath),
      config: loadModelCatalog(catalogPath).config,
      busy: false,
      activeTurns: 0,
      activeJobs: 0,
      lastUserActivityAt: clockMs - 25 * 60_000,
      quotaMap: { updatedAt: new Date(clockMs - 30_000).toISOString(), map: new Map([['codex', { usedPct: 10 }]]) },
      now: clockMs
    })
    assert.equal(gateExhausted.allowed, false)
    assert.equal(gateExhausted.reason, 'retry_backoff_or_exhausted')
    assert.equal(gateExhausted.skippedByRetry[0].reason, 'retry_budget_exhausted')

    // 5. Explicit manual retry bypasses backoff/cap; on success, resets failedAttempts & nextRetryAfter to clean state!
    failModelA = false
    const manualSuccess = await svc2.runBenchmarkNow({ modelKey: modelA.key, now: clockMs })
    assert.equal(manualSuccess.ok, true)
    const finalA = loadModelCatalog(catalogPath).models[modelA.key]
    assert.equal(finalA.status, 'benchmarked')
    assert.equal(finalA.failedAttempts, 0)
    assert.equal(finalA.nextRetryAfter, null)
    assert.equal(checkModelRetryBackoff(finalA, { now: clockMs }).blocked, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 20 P2 regression tests: same-vendor baseline backoff exclusion + true exponential schedule
// ---------------------------------------------------------------------------

test('R20-P2-01 & R20-P2-02: blocked same-vendor model is NEVER executed as uncached baseline, and exponential backoff scales strictly up to 24h cap', async () => {
  const tmpDir = makeTmpDir('cond-v126-r20-base-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const quotaPath = path.join(tmpDir, 'quota.json')
  try {
    const clockMs = new Date('2026-12-22T03:00:00.000Z').getTime()
    const suiteSha = computeArenaSuiteSha()

    // R20-P2-02: verify true exponential schedule for attempts 1..10 across multiple base cooldowns (60m and 5m)
    const expected60mHours = [1, 2, 4, 8, 16, 24, 24, 24, 24, 24]
    let entry60 = {}
    for (let i = 0; i < expected60mHours.length; i += 1) {
      entry60 = recordModelBenchmarkFailureState(entry60, { now: clockMs, suiteSha, retryCooldownMinutes: 60 })
      assert.equal(entry60.failedAttempts, i + 1)
      assert.equal(
        entry60.nextRetryAfter - clockMs,
        expected60mHours[i] * 3600_000,
        `60m base attempt #${i + 1} must be ${expected60mHours[i]}h`
      )
    }

    const expected5mMinutes = [5, 10, 20, 40, 80, 160, 320, 640, 1280, 1440]
    let entry5 = {}
    for (let i = 0; i < expected5mMinutes.length; i += 1) {
      entry5 = recordModelBenchmarkFailureState(entry5, { now: clockMs, suiteSha, retryCooldownMinutes: 5 })
      assert.equal(entry5.failedAttempts, i + 1)
      assert.equal(
        entry5.nextRetryAfter - clockMs,
        expected5mMinutes[i] * 60_000,
        `5m base attempt #${i + 1} must be ${expected5mMinutes[i]}m`
      )
    }

    // R20-P2-01: two SAME-AGENT / SAME-VENDOR models (`codex:gpt-5-broken` cooling/exhausted, `codex:gpt-5-good` eligible)
    const modelA = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5-broken' })
    const modelB = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5-good' })
    for (const [label, failState] of [
      ['active_cooldown', { failedAttempts: 1, lastFailedAt: clockMs - 60_000, nextRetryAfter: clockMs + 59 * 60_000, failedSuiteSha: suiteSha }],
      ['budget_exhausted', { failedAttempts: 3, lastFailedAt: clockMs - 48 * 3600_000, nextRetryAfter: clockMs - 24 * 3600_000, failedSuiteSha: suiteSha }]
    ]) {
      const cat = createEmptyModelCatalog({ retryCooldownMinutes: 60, maxAutoRetryAttempts: 3, maxDailyBenchmarks: 3, includeBridgeScan: false }, clockMs)
      cat.models[modelA.key] = { ...modelA, status: 'new_untested', firstSeenAt: clockMs - 20_000, lastSeenAt: clockMs, ...failState }
      cat.models[modelB.key] = { ...modelB, status: 'new_untested', firstSeenAt: clockMs - 10_000, lastSeenAt: clockMs }
      cat.lastScanAt = clockMs + 20 * 60_000
      saveModelCatalog(cat, catalogPath)
      const tickTime = clockMs + 20 * 60_000
      makeFreshQuotaFile(quotaPath, [{ provider: 'codex', windows: [{ used_percent: 10 }] }], tickTime)

      // Gate MUST select B with baselineModel: null (NEVER uncached blocked A!)
      const gate = evaluateIdleArenaGate({
        catalog: cat,
        config: cat.config,
        busy: false,
        activeTurns: 0,
        activeJobs: 0,
        lastUserActivityAt: clockMs - 20 * 60_000,
        quotaMap: { updatedAt: new Date(clockMs).toISOString(), map: new Map([['codex', { usedPct: 10 }]]) },
        now: clockMs
      })
      assert.equal(gate.allowed, true, `${label}: B must be admitted`)
      assert.equal(gate.targetModel.key, modelB.key)
      assert.equal(gate.baselineModel, null, `${label}: blocked uncached A must NEVER be chosen as baseline`)

      // Real idle tick execution MUST invoke worker ONLY for B (ZERO calls for A — runner must NOT re-resolve A!)
      const invokedModels = []
      const svc = createModelRadarService({
        catalogPath,
        quotaSnapshotPath: quotaPath,
        experiencePath: null,
        playbookPath: null,
        nowFn: () => clockMs,
        workerRunner: async ({ agentId, modelId, taskId }) => {
          invokedModels.push(modelId)
          if (taskId === 'arena_implement_fix') {
            return { ok: true, exitCode: 0, output: makeFencedClampReply(), provenance: makeValidProvenance(agentId, 'openai', modelId) }
          }
          if (taskId === 'arena_review_bug_hunt') {
            return { ok: true, exitCode: 0, output: GOOD_REVIEW_TEXT, provenance: makeValidProvenance(agentId, 'openai', modelId) }
          }
          return { ok: true, exitCode: 0, output: GOOD_PROTOCOL_TEXT, provenance: makeValidProvenance(agentId, 'openai', modelId) }
        }
      })
      const tickRes = await svc.tickIdleArena({ now: tickTime })
      assert.equal(tickRes.ok, true, `${label}: B idle benchmark must succeed`)
      assert.equal(invokedModels.includes('gpt-5-good'), true)
      assert.equal(invokedModels.includes('gpt-5-broken'), false, `${label}: blocked A must have ZERO worker invocations`)
    }

    // Valid CACHED baseline reuse MUST still be preserved (zero worker calls for cached baseline!)
    const cachedBase = {
      ...modelA,
      status: 'benchmarked',
      failedAttempts: 3,
      failedSuiteSha: suiteSha,
      benchmark: {
        suiteVersion: BENCHMARK_SUITE_VERSION,
        suiteSha,
        benchmarkValid: true,
        completedAt: clockMs - 60_000,
        results: ARENA_BENCHMARK_TASKS.map((t) => ({ taskId: t.id, role: t.role, executionValid: true, outcome: 'pass', score: 90 })),
        card: { overallScore: 90, verdict: 'comparable', recommendedRoles: ['implement'], benchmarkValid: true }
      }
    }
    const resolvedCached = resolveBaselineModelForEntry(modelB, { [modelA.key]: cachedBase, [modelB.key]: modelB }, {
      suiteVersion: BENCHMARK_SUITE_VERSION,
      suiteSha,
      now: clockMs,
      maxAutoRetryAttempts: 3,
      respectRetryBackoff: true
    })
    assert.equal(resolvedCached?.key, modelA.key, 'valid cached baseline must remain reusable without worker calls')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 21 P2 regression test: per-model failure attribution across target x uncached baseline matrix
// ---------------------------------------------------------------------------

test('R21-P2-01: failure retry budget is attributed strictly to the failing model(s) across all 4 target x baseline outcomes and next idle tick skips cooling baseline', async () => {
  const tmpDir = makeTmpDir('cond-v126-r21-attr-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const quotaPath = path.join(tmpDir, 'quota.json')
  try {
    const baseNow = new Date('2026-12-22T04:00:00.000Z').getTime()
    const modelBase = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5-base' })
    const modelTarget = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5-next' })

    const makeMatrixRunner = (targetMode, baseMode, callsLog) => async ({ agentId, modelId, taskId }) => {
      callsLog.push(modelId)
      const mode = modelId === modelTarget.modelId ? targetMode : baseMode
      if (mode === 'throw') {
        throw new Error(`${modelId}_rejected_exception`)
      }
      if (mode === 'fail') {
        return { ok: false, exitCode: 1, output: '', error: `${modelId}_failed` }
      }
      if (taskId === 'arena_implement_fix') {
        return { ok: true, exitCode: 0, output: makeFencedClampReply(), provenance: makeValidProvenance(agentId, 'openai', modelId) }
      }
      if (taskId === 'arena_review_bug_hunt') {
        return { ok: true, exitCode: 0, output: GOOD_REVIEW_TEXT, provenance: makeValidProvenance(agentId, 'openai', modelId) }
      }
      return { ok: true, exitCode: 0, output: GOOD_PROTOCOL_TEXT, provenance: makeValidProvenance(agentId, 'openai', modelId) }
    }

    const cases = [
      { name: 'target_ok_base_fail', targetMode: 'ok', baseMode: 'fail', expTargetFails: 0, expBaseFails: 1, expValid: false },
      { name: 'target_ok_base_throw', targetMode: 'ok', baseMode: 'throw', expTargetFails: 0, expBaseFails: 1, expValid: false },
      { name: 'target_fail_base_ok', targetMode: 'fail', baseMode: 'ok', expTargetFails: 1, expBaseFails: 0, expValid: false },
      { name: 'target_fail_base_fail', targetMode: 'fail', baseMode: 'fail', expTargetFails: 1, expBaseFails: 1, expValid: false },
      { name: 'target_ok_base_ok', targetMode: 'ok', baseMode: 'ok', expTargetFails: 0, expBaseFails: 0, expValid: true }
    ]

    for (const c of cases) {
      let clockMs = baseNow
      const cat = createEmptyModelCatalog(
        { retryCooldownMinutes: 60, maxAutoRetryAttempts: 3, maxDailyBenchmarks: 3, includeBridgeScan: false },
        clockMs
      )
      cat.models[modelBase.key] = { ...modelBase, status: 'new_untested', firstSeenAt: clockMs - 20_000, lastSeenAt: clockMs }
      cat.models[modelTarget.key] = { ...modelTarget, status: 'new_untested', firstSeenAt: clockMs - 10_000, lastSeenAt: clockMs }
      cat.lastScanAt = clockMs + 60 * 60_000
      saveModelCatalog(cat, catalogPath)

      const calls = []
      const svc = createModelRadarService({
        catalogPath,
        quotaSnapshotPath: quotaPath,
        experiencePath: null,
        playbookPath: null,
        nowFn: () => clockMs,
        workerRunner: makeMatrixRunner(c.targetMode, c.baseMode, calls)
      })

      clockMs += 20 * 60_000
      makeFreshQuotaFile(quotaPath, [{ provider: 'codex', windows: [{ used_percent: 10 }] }], clockMs)
      const res = await svc.tickIdleArena({ now: clockMs })
      assert.equal(res.ok, c.expValid, `${c.name}: ok mismatch`)

      const persisted = loadModelCatalog(catalogPath)
      assert.equal(persisted.models[modelTarget.key].failedAttempts || 0, c.expTargetFails, `${c.name}: target failedAttempts`)
      assert.equal(persisted.models[modelBase.key].failedAttempts || 0, c.expBaseFails, `${c.name}: baseline failedAttempts`)
      assert.equal(persisted.dailyStats.count, c.expValid ? 1 : 0, `${c.name}: dailyStats.count`)

      // For `target_ok_base_fail` AND `target_ok_base_throw` (R22-P2-01): verify healthy target has NO cooldown,
      // broken baseline HAS cooldown, and the VERY NEXT idle tick skips the cooling baseline with ZERO baseline calls!
      if (c.name === 'target_ok_base_fail' || c.name === 'target_ok_base_throw') {
        assert.equal(checkModelRetryBackoff(persisted.models[modelTarget.key], { now: clockMs }).blocked, false)
        assert.equal(checkModelRetryBackoff(persisted.models[modelBase.key], { now: clockMs }).blocked, true)

        clockMs += 30_000
        makeFreshQuotaFile(quotaPath, [{ provider: 'codex', windows: [{ used_percent: 10 }] }], clockMs)
        const nextCalls = []
        const svcNext = createModelRadarService({
          catalogPath,
          quotaSnapshotPath: quotaPath,
          experiencePath: null,
          playbookPath: null,
          nowFn: () => clockMs - 20 * 60_000,
          workerRunner: makeMatrixRunner('ok', c.baseMode, nextCalls)
        })
        const nextTick = await svcNext.tickIdleArena({ now: clockMs })
        assert.equal(nextTick.ok, true, `${c.name}: next idle tick must succeed for healthy target without broken baseline`)
        assert.equal(nextCalls.includes(modelTarget.modelId), true)
        assert.equal(nextCalls.includes(modelBase.modelId), false, `${c.name}: cooling broken baseline must NOT be invoked on next idle tick`)
        assert.equal(loadModelCatalog(catalogPath).models[modelTarget.key].status, 'benchmarked')
      }
    }

    // R22-P2-01: AbortError rejection from workerRunner preserves cancellation semantics without charging retry budget
    let abortClock = baseNow
    const abortCat = createEmptyModelCatalog(
      { retryCooldownMinutes: 60, maxAutoRetryAttempts: 3, maxDailyBenchmarks: 3, includeBridgeScan: false },
      abortClock
    )
    abortCat.models[modelTarget.key] = { ...modelTarget, status: 'new_untested', firstSeenAt: abortClock - 10_000, lastSeenAt: abortClock }
    abortCat.lastScanAt = abortClock + 60 * 60_000
    saveModelCatalog(abortCat, catalogPath)
    abortClock += 20 * 60_000
    makeFreshQuotaFile(quotaPath, [{ provider: 'codex', windows: [{ used_percent: 10 }] }], abortClock)
    const svcAbort = createModelRadarService({
      catalogPath,
      quotaSnapshotPath: quotaPath,
      experiencePath: null,
      playbookPath: null,
      nowFn: () => abortClock - 20 * 60_000,
      workerRunner: async () => {
        const err = new Error('user aborted')
        err.name = 'AbortError'
        throw err
      }
    })
    const abortRes = await svcAbort.tickIdleArena({ now: abortClock })
    assert.equal(abortRes.aborted, true)
    assert.equal(loadModelCatalog(catalogPath).models[modelTarget.key].failedAttempts || 0, 0, 'AbortError must NOT charge retry budget')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Round 23 P2 regression test: exception-path recovery fenced by benchmark lease ownership
// ---------------------------------------------------------------------------

test('R23-P2-01: former owner infrastructure exception after lease transfer NEVER mutates successor catalog state', async () => {
  const tmpDir = makeTmpDir('cond-v126-r23-lease-')
  const catalogPath = path.join(tmpDir, 'model-catalog.json')
  const lockPath = `${catalogPath}.lock`
  const origRmSync = fs.rmSync
  try {
    const nowMs = new Date('2026-12-22T05:00:00.000Z').getTime()
    const target = normalizeDiscoveredModelEntry({ agentId: 'codex', modelId: 'gpt-5-lease' })
    const cat = createEmptyModelCatalog({ includeBridgeScan: false }, nowMs)
    cat.models[target.key] = { ...target, status: 'new_untested', firstSeenAt: nowMs - 10_000, lastSeenAt: nowMs }
    saveModelCatalog(cat, catalogPath)

    const suiteSha = computeArenaSuiteSha()
    const successorBenchmark = {
      suiteVersion: BENCHMARK_SUITE_VERSION,
      suiteSha,
      benchmarkValid: true,
      completedAt: nowMs + 5000,
      results: ARENA_BENCHMARK_TASKS.map((t) => ({ taskId: t.id, role: t.role, executionValid: true, outcome: 'pass', score: 95 })),
      card: { overallScore: 95, verdict: 'strong_upgrade', recommendedRoles: ['implement'], benchmarkValid: true }
    }

    let transferred = false
    const svc = createModelRadarService({
      catalogPath,
      experiencePath: null,
      playbookPath: null,
      nowFn: () => nowMs,
      workerRunner: async ({ cwd }) => {
        if (!transferred) {
          transferred = true
          // Simulate lease transfer to successor Process B + successor persisting its own state!
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: process.pid, ownerId: 'successor_owner_B', modelKey: target.key, startedAt: nowMs + 1000 }) + '\n',
            { mode: 0o600 }
          )
          const cur = loadModelCatalog(catalogPath)
          cur.models[target.key] = {
            ...cur.models[target.key],
            status: 'benchmarked',
            preBenchmarkStatus: 'new_untested',
            failedAttempts: 0,
            lastBenchmarkError: null,
            benchmark: successorBenchmark
          }
          saveModelCatalog(cur, catalogPath)
          // Now trigger an infrastructure exception during fixture cleanup (`fs.rmSync(fixtureDir)` throws EIO!)
          fs.rmSync = (p, ...rest) => {
            if (String(p) === cwd) {
              const e = new Error('simulated EIO during fixture cleanup')
              e.code = 'EIO'
              throw e
            }
            return origRmSync.call(fs, p, ...rest)
          }
        }
        return { ok: true, exitCode: 0, output: makeFencedClampReply(), provenance: makeValidProvenance('codex', 'openai', target.modelId) }
      }
    })

    const res = await svc.runBenchmarkNow({ modelKey: target.key, now: nowMs })
    fs.rmSync = origRmSync

    assert.equal(res.ok, false)
    assert.equal(res.aborted, true)
    assert.equal(res.reason, 'lease_ownership_lost')

    // Successor's persisted state MUST remain 100% intact!
    const persisted = loadModelCatalog(catalogPath).models[target.key]
    assert.equal(persisted.status, 'benchmarked', 'former owner must NOT revert successor status')
    assert.equal(persisted.preBenchmarkStatus, 'new_untested', 'former owner must NOT clear successor preBenchmarkStatus')
    assert.equal(persisted.lastBenchmarkError, null, 'former owner must NOT overwrite successor lastBenchmarkError')
    assert.equal(persisted.failedAttempts, 0, 'former owner must NOT alter successor retry counters')
    assert.equal(persisted.benchmark?.card?.overallScore, 95, 'former owner must NOT touch successor benchmark results')
    // Successor lease file must still belong to successor_owner_B (not unlinked by former owner!)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).ownerId, 'successor_owner_B')
  } finally {
    fs.rmSync = origRmSync
    origRmSync.call(fs, tmpDir, { recursive: true, force: true })
  }
})
