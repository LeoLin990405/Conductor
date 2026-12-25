/**
 * tests/v150-chunk-budget-craq.test.mjs
 *
 * Comprehensive unit tests for 3FS Pillars 2, 3 & 4:
 *   - Pillar 2: Fixed-Size Atomic Chunk Budget Gate (`worker/orchestrator/chunk-budget-gate.mjs`)
 *   - Pillars 3 & 4: CRAQ 3-Tier Shared Context & File Leases (`worker/orchestrator/craq-context-store.mjs`)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CHUNK_LIFECYCLE_PHASES,
  DEFAULT_CHUNK_SOFT_BUDGET_SEC,
  MAX_CHUNK_TARGET_FILES,
  evaluateChunkBudget,
  formatChunkBudgetRejectionMessage
} from '../worker/orchestrator/chunk-budget-gate.mjs'

import {
  CRAQ_CONTEXT_FILENAME,
  CRAQ_FACT_KINDS,
  CRAQ_FACT_STATES,
  CRAQ_MANIFEST_FILENAME,
  CRAQ_SCHEMA_VERSION,
  DEFAULT_FILE_LEASE_TTL_MS,
  DEFAULT_MANIFEST_MAX_CHARS,
  MAX_FACT_SUMMARY_CHARS,
  acquireFileLeases,
  commitFactTail,
  createEmptyCraqStore,
  detectContextDrift,
  listActiveFileLeases,
  loadCraqContextStore,
  normalizeCraqFilePath,
  normalizeCraqStore,
  proposeDirtyFact,
  releaseFileLeases,
  renderThreeTierContextManifest,
  resolveCraqContextPath,
  saveCraqContextStore,
  writeCraqManifestFile
} from '../worker/orchestrator/craq-context-store.mjs'

function makeTempDir(prefix = 'conductor-v150-craq-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

// ============================================================================
// Pillar 2: Chunk Budget Gate
// ============================================================================

test('chunk-budget-gate: exports hard constants and zero sibling orchestrator imports', () => {
  assert.equal(MAX_CHUNK_TARGET_FILES, 5)
  assert.equal(DEFAULT_CHUNK_SOFT_BUDGET_SEC, 600)
  assert.deepEqual(CHUNK_LIFECYCLE_PHASES, ['research', 'implement', 'test_full', 'review', 'merge'])
  assert.deepEqual(CRAQ_FACT_STATES, ['dirty', 'committed', 'superseded'])
  assert.deepEqual(CRAQ_FACT_KINDS, ['contract', 'root_cause', 'commit', 'constraint', 'finding'])
  assert.equal(DEFAULT_MANIFEST_MAX_CHARS, 3200)
  assert.equal(normalizeCraqFilePath('./a\\b//c/'), 'a/b/c')
  assert.equal(normalizeCraqStore(null, { mainHead: 'h0' }).mainHead, 'h0')

  const gateSrc = fs.readFileSync(
    new URL('../worker/orchestrator/chunk-budget-gate.mjs', import.meta.url),
    'utf8'
  )
  const craqSrc = fs.readFileSync(
    new URL('../worker/orchestrator/craq-context-store.mjs', import.meta.url),
    'utf8'
  )
  const importRe = /^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm
  for (const [name, src] of [
    ['chunk-budget-gate.mjs', gateSrc],
    ['craq-context-store.mjs', craqSrc]
  ]) {
    for (const m of src.matchAll(importRe)) {
      assert.ok(
        m[1].startsWith('node:'),
        `${name} must only import node:* built-ins, found: ${m[1]}`
      )
    }
  }
  assert.ok(gateSrc.split(/\r?\n/).length <= 450, 'chunk-budget-gate.mjs must stay <= 450 LOC')
  assert.ok(craqSrc.split(/\r?\n/).length <= 650, 'craq-context-store.mjs must stay <= 650 LOC')
})

test('chunk-budget-gate: passes clean read-only slices and single-phase build slices (<= 5 files)', () => {
  const readOnly = evaluateChunkBudget({
    role: 'research',
    mode: 'plan',
    label: 'Inspect auth middleware',
    brief: 'Read src/auth.mjs and src/session.mjs to trace token refresh flow.'
  })
  assert.equal(readOnly.ok, true)
  assert.equal(readOnly.severity, 'ok')
  assert.deepEqual(readOnly.violations, [])
  assert.deepEqual(readOnly.suggestedChunks, [])
  assert.deepEqual(readOnly.extractedFiles, ['src/auth.mjs', 'src/session.mjs'])
  assert.equal(readOnly.softBudgetSec, 600)
  assert.equal(formatChunkBudgetRejectionMessage(readOnly), '')

  const singlePhaseBuild = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Add CRAQ store helper',
    brief:
      'Implement lease renewal in src/lease.mjs and run targeted test: node --test tests/lease.test.mjs',
    targetFiles: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs']
  })
  assert.equal(singlePhaseBuild.ok, true)
  assert.equal(singlePhaseBuild.severity, 'ok')
  assert.deepEqual(singlePhaseBuild.violations, [])
  assert.equal(singlePhaseBuild.extractedFiles.length, 7) // 5 explicit + 2 referenced, explicit <= 5 passes

  const targetedPytest = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Fix parser edge case',
    brief: 'Fix tokenizer in pkg/parser.py and run pytest -q tests/test_parser.py',
    targetFiles: ['pkg/parser.py', 'tests/test_parser.py']
  })
  assert.equal(targetedPytest.ok, true)
  assert.equal(targetedPytest.severity, 'ok')
  assert.deepEqual(targetedPytest.violations, [])
})

test('chunk-budget-gate: blocks monolithic bundle (a) edit + full test suite + git merge/push', () => {
  const res = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Fix auth, run full tests, merge and push',
    brief: '修改 src/auth.mjs，跑 pytest（全量测试），然后 git merge main && git push origin main',
    command: 'sa-worker --role implement --output /tmp/out.log'
  })
  assert.equal(res.ok, false)
  assert.equal(res.severity, 'block')
  const codes = res.violations.map((v) => v.code)
  assert.ok(codes.includes('MONOLITHIC_EDIT_TEST_MERGE'), `expected MONOLITHIC_EDIT_TEST_MERGE, got ${codes}`)
  assert.ok(codes.includes('MULTI_PHASE_BUNDLE'), `expected MULTI_PHASE_BUNDLE, got ${codes}`)
  assert.ok(res.suggestedChunks.length >= 3)
  assert.ok(res.suggestedChunks.some((c) => c.phase === 'implement' && c.mode === 'build'))
  assert.ok(res.suggestedChunks.some((c) => c.phase === 'test_full' && c.role === 'review'))
  assert.ok(res.suggestedChunks.some((c) => c.phase === 'merge'))
  // /tmp/out.log from --output flag must NOT pollute extractedFiles
  assert.ok(!res.extractedFiles.some((f) => f.includes('out.log')))

  const msg = formatChunkBudgetRejectionMessage(res)
  assert.match(msg, /BLOCKED/)
  assert.match(msg, /MONOLITHIC_EDIT_TEST_MERGE/)
  assert.match(msg, /建议拆分方案/)
  assert.match(msg, /<= 5/)
})

test('chunk-budget-gate: blocks (b) > MAX_CHUNK_TARGET_FILES explicit target files with shard hints', () => {
  const files = [
    'src/m1.mjs',
    'src/m2.mjs',
    'src/m3.mjs',
    'src/m4.mjs',
    'src/m5.mjs',
    'src/m6.mjs',
    'src/m7.mjs'
  ]
  const res = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Refactor orchestrator modules',
    targetFiles: files
  })
  assert.equal(res.ok, false)
  assert.equal(res.severity, 'block')
  assert.ok(res.violations.some((v) => v.code === 'TOO_MANY_TARGET_FILES'))
  assert.equal(res.suggestedChunks.length, 2)
  assert.match(res.suggestedChunks[0].titleHint, /Shard 1\/2/)
  assert.match(res.suggestedChunks[1].titleHint, /Shard 2\/2/)

  const msg = formatChunkBudgetRejectionMessage(res)
  assert.match(msg, /TOO_MANY_TARGET_FILES/)
  assert.match(msg, /Shard 1\/2/)
})

test('chunk-budget-gate: blocks (c) combining >= 3 distinct lifecycle phases', () => {
  const res = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'End-to-end delivery',
    brief: '先全面调研调度器架构，再实现改动，然后进行独立代码审查并合入主干'
  })
  assert.equal(res.ok, false)
  assert.equal(res.severity, 'block')
  assert.ok(res.violations.some((v) => v.code === 'MULTI_PHASE_BUNDLE'))
  const phases = res.suggestedChunks.map((c) => c.phase)
  assert.deepEqual(phases, ['research', 'implement', 'review', 'merge'])
})

test('chunk-budget-gate: emits non-blocking warn for 2-phase mutating + full test suite', () => {
  const res = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Edit cache and run npm test all',
    brief: 'Implement cache eviction in src/cache.mjs and run npm test all'
  })
  assert.equal(res.ok, true)
  assert.equal(res.severity, 'warn')
  assert.ok(res.violations.some((v) => v.code === 'COMBINED_MUTATE_AND_FULL_TEST'))
  assert.equal(res.suggestedChunks.length, 2)

  const msg = formatChunkBudgetRejectionMessage(res)
  assert.match(msg, /WARN/)
  assert.match(msg, /COMBINED_MUTATE_AND_FULL_TEST/)
})

// ============================================================================
// Pillar 3 & 4: CRAQ Context Store, File Leases & 3-Tier Manifest
// ============================================================================

test('craq-context-store: atomic 0600 save/load and symlink safety', () => {
  const dir = makeTempDir()
  try {
    const store = createEmptyCraqStore({ mainHead: 'aaa1111', nowMs: 1_700_000_000_000 })
    assert.equal(store.schemaVersion, CRAQ_SCHEMA_VERSION)
    assert.equal(store.contextEpoch, 0)
    assert.equal(store.mainHead, 'aaa1111')

    const savedPath = saveCraqContextStore(store, dir, { nowMs: 1_700_000_001_000 })
    assert.equal(savedPath, resolveCraqContextPath(dir))
    assert.equal(savedPath, path.join(dir, CRAQ_CONTEXT_FILENAME))
    if (process.platform !== 'win32') {
      const mode = fs.statSync(savedPath).mode & 0o777
      assert.equal(mode, 0o600, `expected 0600 permissions, got ${mode.toString(8)}`)
    }

    const reloaded = loadCraqContextStore(dir)
    assert.equal(reloaded.schemaVersion, 1)
    assert.equal(reloaded.mainHead, 'aaa1111')
    assert.equal(reloaded.updatedAt, 1_700_000_001_000)

    // Corrupt JSON fails open to clean empty store
    fs.writeFileSync(savedPath, '{not-json', { mode: 0o600 })
    const recovered = loadCraqContextStore(dir, { mainHead: 'fallback-head' })
    assert.equal(recovered.contextEpoch, 0)
    assert.equal(recovered.mainHead, 'fallback-head')

    // Symlink target must be rejected for save, load, and manifest write
    const symDir = makeTempDir('conductor-v150-sym-')
    const decoy = path.join(symDir, 'decoy.json')
    fs.writeFileSync(decoy, '{}', 'utf8')
    fs.symlinkSync(decoy, path.join(symDir, CRAQ_CONTEXT_FILENAME))
    fs.symlinkSync(decoy, path.join(symDir, CRAQ_MANIFEST_FILENAME))

    assert.throws(() => loadCraqContextStore(symDir), /symbolic link/i)
    assert.throws(() => saveCraqContextStore(store, symDir), /symbolic link/i)
    assert.throws(() => writeCraqManifestFile(store, symDir), /symbolic link/i)

    // Symlinked scratchDir itself must also be rejected
    const linkDir = path.join(os.tmpdir(), `conductor-v150-linkdir-${Date.now()}`)
    fs.symlinkSync(dir, linkDir)
    try {
      assert.throws(() => saveCraqContextStore(store, linkDir), /symbolic link/i)
      assert.throws(() => writeCraqManifestFile(store, linkDir), /symbolic link/i)
    } finally {
      fs.unlinkSync(linkDir)
      fs.rmSync(symDir, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('craq-context-store: file lease acquisition, atomic conflict rejection, renewal, release & TTL expiry', () => {
  const t0 = 1_700_000_000_000
  const store = createEmptyCraqStore({ nowMs: t0 })

  // Chunk A acquires 2 files
  const acqA = acquireFileLeases(store, {
    chunkId: 'chunk-a',
    jobId: 'job-a',
    agentId: 'codex',
    files: ['./src/a.mjs', 'src/b.mjs'],
    ttlMs: 10_000,
    nowMs: t0
  })
  assert.equal(acqA.ok, true)
  assert.deepEqual(acqA.acquired, ['src/a.mjs', 'src/b.mjs'])
  assert.deepEqual(acqA.conflicts, [])
  assert.equal(store.leases['src/a.mjs'].expiresAt, t0 + 10_000)

  // Chunk B attempts to acquire [src/c.mjs, src/b.mjs] -> atomic rejection (src/c.mjs must NOT be leased!)
  const acqB = acquireFileLeases(store, {
    chunkId: 'chunk-b',
    jobId: 'job-b',
    agentId: 'claude',
    files: ['src/c.mjs', 'src/b.mjs'],
    nowMs: t0 + 1_000
  })
  assert.equal(acqB.ok, false)
  assert.equal(acqB.acquired.length, 0)
  assert.equal(acqB.conflicts.length, 1)
  assert.equal(acqB.conflicts[0].file, 'src/b.mjs')
  assert.equal(acqB.conflicts[0].heldBy.chunkId, 'chunk-a')
  assert.equal(store.leases['src/c.mjs'], undefined, 'atomic lease must not partially acquire on conflict')

  // Directory/subpath overlap conflict check
  const acqDirOverlap = acquireFileLeases(store, {
    chunkId: 'chunk-dir',
    jobId: 'job-dir',
    files: ['src'],
    nowMs: t0 + 1_500
  })
  assert.equal(acqDirOverlap.ok, false)
  assert.equal(acqDirOverlap.conflicts[0].conflictingLeasePath, 'src/a.mjs')

  // Same chunk renewing its own lease succeeds and extends TTL
  const renewA = acquireFileLeases(store, {
    chunkId: 'chunk-a',
    jobId: 'job-a',
    agentId: 'codex',
    files: ['src/a.mjs'],
    ttlMs: DEFAULT_FILE_LEASE_TTL_MS,
    nowMs: t0 + 2_000
  })
  assert.equal(renewA.ok, true)
  assert.equal(store.leases['src/a.mjs'].expiresAt, t0 + 2_000 + DEFAULT_FILE_LEASE_TTL_MS)

  // After t0 + 10_000, src/b.mjs expires while renewed src/a.mjs stays live
  const activeAtT11 = listActiveFileLeases(store, t0 + 11_000)
  assert.deepEqual(Object.keys(activeAtT11), ['src/a.mjs'])
  assert.equal(store.leases['src/b.mjs'], undefined)

  // Now Chunk B can acquire src/b.mjs cleanly
  const acqBRetry = acquireFileLeases(store, {
    chunkId: 'chunk-b',
    jobId: 'job-b',
    agentId: 'claude',
    files: ['src/b.mjs', 'src/c.mjs'],
    nowMs: t0 + 11_000
  })
  assert.equal(acqBRetry.ok, true)
  assert.deepEqual(acqBRetry.acquired, ['src/b.mjs', 'src/c.mjs'])

  // Release Chunk B leases; Chunk A remains untouched
  const relB = releaseFileLeases(store, { chunkId: 'chunk-b', jobId: 'job-b', nowMs: t0 + 12_000 })
  assert.deepEqual(relB.released.sort(), ['src/b.mjs', 'src/c.mjs'])
  assert.equal(relB.remainingCount, 1)
  assert.ok(store.leases['src/a.mjs'])
})

test('craq-context-store: CRAQ dirty -> committed tail promotion, epoch bump, and reject -> superseded', () => {
  const t0 = 1_700_000_000_000
  const store = createEmptyCraqStore({ mainHead: '1111aaaa', nowMs: t0 })

  const longSummary = 'A'.repeat(300)
  const f1 = proposeDirtyFact(store, {
    chunkId: 'chunk-1',
    kind: 'contract',
    module: 'orchestrator',
    files: ['worker/orchestrator/chunk-budget-gate.mjs'],
    summary: longSummary,
    commitSha: 'deadbeef1234',
    proposedBy: 'worker-codex',
    nowMs: t0 + 100
  })
  assert.equal(f1.state, 'dirty')
  assert.equal(f1.kind, 'contract')
  assert.equal(f1.epoch, 0)
  assert.equal(f1.committedAt, null)
  assert.ok(f1.summary.length <= MAX_FACT_SUMMARY_CHARS, 'summary must be capped <= 240 chars')
  assert.equal(store.contextEpoch, 0)

  // Tail APPROVE promotes dirty -> committed, increments contextEpoch, updates mainHead
  const commitRes = commitFactTail(store, {
    factId: f1.id,
    verifiedBy: 'v15-verifier',
    verdict: 'APPROVE',
    mainHead: '2222bbbb',
    nowMs: t0 + 500
  })
  assert.equal(commitRes.ok, true)
  assert.equal(commitRes.action, 'committed')
  assert.equal(commitRes.contextEpoch, 1)
  assert.equal(store.contextEpoch, 1)
  assert.equal(store.mainHead, '2222bbbb')
  assert.equal(f1.state, 'committed')
  assert.equal(f1.verifiedBy, 'v15-verifier')
  assert.equal(f1.committedAt, t0 + 500)
  assert.equal(f1.epoch, 1)

  // Second dirty fact rejected by reviewer -> superseded, contextEpoch unchanged!
  const f2 = proposeDirtyFact(store, {
    chunkId: 'chunk-2',
    kind: 'root_cause',
    module: 'runtime',
    files: ['worker/runtime/foo.mjs'],
    summary: 'Unverified speculative claim that failed verification',
    proposedBy: 'worker-2',
    nowMs: t0 + 600
  })
  const rejectRes = commitFactTail(store, {
    chunkId: 'chunk-2',
    verifiedBy: 'v15-verifier',
    verdict: 'CHANGES_REQUESTED',
    nowMs: t0 + 700
  })
  assert.equal(rejectRes.ok, true)
  assert.equal(rejectRes.action, 'superseded')
  assert.equal(rejectRes.contextEpoch, 1)
  assert.equal(store.contextEpoch, 1)
  assert.equal(f2.state, 'superseded')

  // Committing again when no dirty facts match is a safe noop
  const noopRes = commitFactTail(store, { chunkId: 'chunk-2', verdict: 'APPROVE', nowMs: t0 + 800 })
  assert.equal(noopRes.ok, false)
  assert.equal(noopRes.action, 'noop')
  assert.equal(store.contextEpoch, 1)
})

test('craq-context-store: detectContextDrift catches head movement and epoch delta', () => {
  const clean = detectContextDrift({
    baseMainHead: 'abc1234',
    baseEpoch: 2,
    currentMainHead: 'abc1234',
    currentEpoch: 2
  })
  assert.deepEqual(clean, { drifted: false, headChanged: false, epochDelta: 0, advisory: '' })

  const driftedHead = detectContextDrift({
    baseMainHead: 'abc1234',
    baseEpoch: 2,
    currentMainHead: 'def5678',
    currentEpoch: 2
  })
  assert.equal(driftedHead.drifted, true)
  assert.equal(driftedHead.headChanged, true)
  assert.equal(driftedHead.epochDelta, 0)
  assert.match(driftedHead.advisory, /mainHead moved/)

  const driftedBoth = detectContextDrift({
    baseMainHead: 'abc1234',
    baseEpoch: 1,
    currentMainHead: 'def5678',
    currentEpoch: 4
  })
  assert.equal(driftedBoth.drifted, true)
  assert.equal(driftedBoth.headChanged, true)
  assert.equal(driftedBoth.epochDelta, 3)
  assert.match(driftedBoth.advisory, /\+3/)
})

test('craq-context-store: 3-tier manifest enforces implementer committed-only isolation vs reviewer dirty visibility + writes 0600 file', () => {
  const t0 = 1_700_000_000_000
  const store = createEmptyCraqStore({ mainHead: 'head-v2', nowMs: t0 })

  acquireFileLeases(store, {
    chunkId: 'chunk-leases',
    jobId: 'job-9',
    agentId: 'codex',
    files: ['worker/orchestrator/craq-context-store.mjs'],
    nowMs: t0
  })

  // Committed fact (relevant to targetFiles & focusModule)
  const committedRelevant = proposeDirtyFact(store, {
    chunkId: 'chunk-c1',
    kind: 'contract',
    module: 'orchestrator',
    files: ['worker/orchestrator/craq-context-store.mjs'],
    summary: 'Committed contract: all CRAQ store writes must use 0600 atomic rename.',
    commitSha: '1234567890ab',
    proposedBy: 'chunk-craq',
    nowMs: t0 + 10
  })
  commitFactTail(store, {
    factId: committedRelevant.id,
    verifiedBy: 'v15-verifier',
    verdict: 'APPROVE',
    mainHead: 'head-v2',
    nowMs: t0 + 20
  })

  // Committed fact (unrelated module, should rank lower)
  const committedUnrelated = proposeDirtyFact(store, {
    chunkId: 'chunk-c2',
    kind: 'finding',
    module: 'docs',
    files: ['README.md'],
    summary: 'Committed docs note: README updated for v15.',
    proposedBy: 'integrator',
    nowMs: t0 + 30
  })
  commitFactTail(store, {
    factId: committedUnrelated.id,
    verifiedBy: 'v15-verifier',
    verdict: 'APPROVE',
    nowMs: t0 + 40
  })

  // Dirty fact awaiting tail review
  proposeDirtyFact(store, {
    chunkId: 'chunk-dirty',
    kind: 'constraint',
    module: 'orchestrator',
    files: ['worker/orchestrator/craq-context-store.mjs'],
    summary: 'DIRTY_SECRET_PENDING_TAIL: awaiting reviewer verification before implementers see it.',
    proposedBy: 'worker-alpha',
    nowMs: t0 + 50
  })

  // Superseded fact (must NEVER appear for anyone)
  const sup = proposeDirtyFact(store, {
    chunkId: 'chunk-bad',
    kind: 'finding',
    module: 'orchestrator',
    files: ['worker/orchestrator/craq-context-store.mjs'],
    summary: 'SUPERSEDED_NEVER_SHOW: rejected hypothesis.',
    proposedBy: 'worker-beta',
    nowMs: t0 + 60
  })
  commitFactTail(store, { factId: sup.id, verdict: 'REJECT', nowMs: t0 + 70 })

  // 1. Implementer view: committed-only isolation, drift warning shown, relevant fact ranked first
  const implManifest = renderThreeTierContextManifest({
    store,
    backlogL0: 'Deliver 3FS continuous orchestrator with CRAQ shared context.',
    role: 'implement',
    targetFiles: ['worker/orchestrator/craq-context-store.mjs'],
    focusModule: 'orchestrator',
    baseMainHead: 'head-v1',
    baseEpoch: 0,
    maxChars: 3200,
    nowMs: t0 + 100
  })
  assert.ok(implManifest.length <= 3200)
  assert.match(implManifest, /## L0: Goal, Epoch & Active File Leases/)
  assert.match(implManifest, /## L1: CRAQ Facts/)
  assert.match(implManifest, /## L2: Cold Chunk Pointers/)
  assert.match(implManifest, /DRIFT WARNING:/)
  assert.match(implManifest, /Active File Leases \(1\)/)
  assert.match(implManifest, /Committed contract: all CRAQ store writes/)
  assert.ok(!implManifest.includes('DIRTY_SECRET_PENDING_TAIL'), 'implementer MUST NOT see dirty facts')
  assert.ok(!implManifest.includes('SUPERSEDED_NEVER_SHOW'), 'superseded facts must be hidden')
  assert.match(implManifest, /scratch\/chunks\/chunk-c1\.md/)
  assert.match(implManifest, /scratch\/chunks\/chunk-leases\.md/)
  // Relevant orchestrator contract appears before unrelated README finding
  assert.ok(
    implManifest.indexOf('Committed contract') < implManifest.indexOf('Committed docs note'),
    'relevant targetFile/focusModule fact must rank above unrelated fact'
  )

  // 2. Reviewer view: sees BOTH committed AND dirty facts awaiting Tail verification, still hides superseded
  const reviewManifest = renderThreeTierContextManifest({
    store,
    backlogL0: 'Verify pending chunks.',
    role: 'review',
    targetFiles: ['worker/orchestrator/craq-context-store.mjs'],
    focusModule: 'orchestrator',
    baseMainHead: 'head-v2',
    maxChars: 3200,
    nowMs: t0 + 100
  })
  assert.match(reviewManifest, /committed\+dirty\(tail-review\)/)
  assert.match(reviewManifest, /DIRTY_SECRET_PENDING_TAIL/)
  assert.match(reviewManifest, /\[DIRTY pending-tail\]/)
  assert.match(reviewManifest, /Committed contract: all CRAQ store writes/)
  assert.ok(!reviewManifest.includes('SUPERSEDED_NEVER_SHOW'))
  assert.match(reviewManifest, /scratch\/chunks\/chunk-dirty\.md/)
  assert.ok(!reviewManifest.includes('DRIFT WARNING:'), 'no drift when baseMainHead matches and baseEpoch omitted')

  // 3. Budget cap enforcement
  const tightManifest = renderThreeTierContextManifest({
    store,
    backlogL0: 'X'.repeat(500),
    role: 'review',
    maxChars: 420,
    nowMs: t0 + 100
  })
  assert.ok(tightManifest.length <= 420, `expected <= 420 chars, got ${tightManifest.length}`)

  // 4. Persisting craq-manifest.md on disk (0600)
  const dir = makeTempDir()
  try {
    const written = writeCraqManifestFile(store, dir, {
      backlogL0: 'Deliver 3FS orchestrator.',
      role: 'implement',
      targetFiles: ['worker/orchestrator/craq-context-store.mjs'],
      nowMs: t0 + 100
    })
    assert.equal(written.path, path.join(dir, CRAQ_MANIFEST_FILENAME))
    assert.equal(written.contextEpoch, 2)
    assert.equal(fs.readFileSync(written.path, 'utf8').trim(), written.content.trim())
    if (process.platform !== 'win32') {
      const mode = fs.statSync(written.path).mode & 0o777
      assert.equal(mode, 0o600)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
