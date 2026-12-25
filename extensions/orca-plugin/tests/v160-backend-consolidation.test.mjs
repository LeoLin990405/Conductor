/**
 * tests/v160-backend-consolidation.test.mjs
 *
 * TDD suite for Conductor v16.0 backend consolidation deliverables:
 *   1. roster-quota.mjs: ponytailLevel, tddStrictForCode, chunkBudgetMode sanitizers & persistence
 *   2. freehand-slash.mjs: /grill <goal> & /ponytail [lite|full|ultra] commands
 *   3. knowledge/harness-profile.mjs: promoteHighConfidenceInstincts (ECC Instinct pattern)
 *   4. Consolidated atomic-write helpers (symlink refusal, 0o600 perms, tmp cleanup)
 *   5. eval-datasets/v160-fusion-edd.jsonl: 12 bilingual leak-free golden EDD samples
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_ROUTING_POLICY,
  VALID_CHUNK_BUDGET_MODES,
  VALID_PONYTAIL_LEVELS,
  loadRoutingPolicy,
  sanitizeChunkBudgetMode,
  sanitizePolicyPonytailLevel,
  saveRoutingPolicy
} from '../worker/orchestrator/roster-quota.mjs'
import {
  FREEHAND_ORCHESTRATE_COMMANDS,
  applyPonytailSlashCommand,
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
} from '../worker/orchestrator/freehand-slash.mjs'
import { writeFileAtomicPrivate } from '../worker/orchestrator/event-log-store.mjs'
import { promoteHighConfidenceInstincts } from '../worker/knowledge/harness-profile.mjs'
import { loadEvalDataset } from '../worker/decision/edd-evaluator.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATASET_PATH = path.resolve(__dirname, '../worker/eval-datasets/v160-fusion-edd.jsonl')

function makeTempDir(prefix = 'sa-v160-consolidation-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('roster-quota: v16 policy defaults, sanitizers, and persistence round-trip', () => {
  assert.deepEqual([...VALID_PONYTAIL_LEVELS], ['lite', 'full', 'ultra'])
  assert.deepEqual([...VALID_CHUNK_BUDGET_MODES], ['advisory', 'enforce'])
  assert.equal(DEFAULT_ROUTING_POLICY.ponytailLevel, 'full')
  assert.equal(DEFAULT_ROUTING_POLICY.tddStrictForCode, true)
  assert.equal(DEFAULT_ROUTING_POLICY.chunkBudgetMode, 'advisory')

  assert.equal(sanitizePolicyPonytailLevel('ULTRA'), 'ultra')
  assert.equal(sanitizePolicyPonytailLevel('lite'), 'lite')
  assert.equal(sanitizePolicyPonytailLevel('bogus', 'full'), 'full')
  assert.equal(sanitizeChunkBudgetMode('ENFORCE'), 'enforce')
  assert.equal(sanitizeChunkBudgetMode('unknown', 'advisory'), 'advisory')

  const tmp = makeTempDir()
  try {
    const policyPath = path.join(tmp, 'routing-policy.json')
    const initial = loadRoutingPolicy(policyPath)
    assert.equal(initial.ponytailLevel, 'full')
    assert.equal(initial.tddStrictForCode, true)
    assert.equal(initial.chunkBudgetMode, 'advisory')

    const saved = saveRoutingPolicy(
      { ponytailLevel: 'ultra', tddStrictForCode: false, chunkBudgetMode: 'enforce' },
      policyPath
    )
    assert.equal(saved.ponytailLevel, 'ultra')
    assert.equal(saved.tddStrictForCode, false)
    assert.equal(saved.chunkBudgetMode, 'enforce')

    const reloaded = loadRoutingPolicy(policyPath)
    assert.equal(reloaded.ponytailLevel, 'ultra')
    assert.equal(reloaded.tddStrictForCode, false)
    assert.equal(reloaded.chunkBudgetMode, 'enforce')

    // Invalid string values must NOT clobber persisted booleans/enums
    const patchedBad = saveRoutingPolicy(
      { ponytailLevel: 'hyper', tddStrictForCode: 'false', chunkBudgetMode: 'hardcore' },
      policyPath
    )
    assert.equal(patchedBad.ponytailLevel, 'ultra')
    assert.equal(patchedBad.tddStrictForCode, false)
    assert.equal(patchedBad.chunkBudgetMode, 'enforce')

    // Explicit boolean true restores tddStrictForCode
    const restored = saveRoutingPolicy({ tddStrictForCode: true }, policyPath)
    assert.equal(restored.tddStrictForCode, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('freehand-slash: /grill exposes grill mode flag, architect/plan routing, and composes cleanly', () => {
  assert.ok(FREEHAND_ORCHESTRATE_COMMANDS['/grill'])
  assert.ok(FREEHAND_ORCHESTRATE_COMMANDS['/ponytail'])

  const discovered = discoverFreehandSlashCommands({ cwd: '' })
  assert.ok(discovered.some((c) => c.cmd === '/grill'))
  assert.ok(discovered.some((c) => c.cmd === '/ponytail'))

  const grill = resolveFreehandSlashPreflight({
    text: '/grill 重构跨模块鉴权并支持 SSO',
    roster: []
  })
  assert.equal(grill.active, true)
  assert.equal(grill.ok, true)
  assert.equal(grill.command, '/grill')
  assert.equal(grill.modifiers.grill, true)
  assert.equal(grill.eventPayload.modifiers.grill, true)
  assert.equal(grill.grillGoal, '重构跨模块鉴权并支持 SSO')
  assert.equal(grill.recommendedRole, 'architect')
  assert.equal(grill.recommendedExecMode, 'plan')
  assert.match(grill.brainPrompt, /\[FREEHAND_GRILL\]/)
  assert.match(grill.brainPrompt, /2[–-]4/)

  const composed = resolveFreehandSlashPreflight({
    text: '/grill /plan 给结算服务加幂等键',
    roster: []
  })
  assert.equal(composed.active, true)
  assert.equal(composed.ok, true)
  assert.equal(composed.modifiers.grill, true)
  assert.deepEqual(composed.commands, ['/grill', '/plan'])
})

test('freehand-slash: /ponytail is pure without policyPath, persists cleanly with policyPath, and rejects invalid levels', () => {
  const tmp = makeTempDir()
  try {
    const policyPath = path.join(tmp, 'routing-policy.json')

    // Pure parse without policyPath does not claim persistence
    const pureRes = resolveFreehandSlashPreflight({ text: '/ponytail ultra', roster: [] })
    assert.equal(pureRes.active, true)
    assert.equal(pureRes.ok, true)
    assert.equal(pureRes.controlAction, 'ponytail')
    assert.equal(pureRes.ponytailLevel, 'ultra')
    assert.equal(pureRes.persisted, false)
    assert.match(pureRes.confirmationText, /ultra/)
    assert.equal(fs.existsSync(policyPath), false)

    // With policyPath, persists cleanly and reports honest confirmation
    const savedRes = resolveFreehandSlashPreflight({
      text: '/ponytail lite',
      roster: [],
      policyPath
    })
    assert.equal(savedRes.ok, true)
    assert.equal(savedRes.persisted, true)
    assert.equal(savedRes.ponytailLevel, 'lite')
    assert.equal(savedRes.previousPonytailLevel, 'full')
    assert.match(savedRes.confirmationText, /lite/)
    assert.equal(loadRoutingPolicy(policyPath).ponytailLevel, 'lite')

    // Empty /ponytail queries current level honestly
    const queryRes = resolveFreehandSlashPreflight({
      text: '/ponytail',
      roster: [],
      policyPath
    })
    assert.equal(queryRes.ok, true)
    assert.equal(queryRes.controlAction, 'ponytail')
    assert.equal(queryRes.ponytailLevel, 'lite')
    assert.equal(queryRes.persisted, false)
    assert.match(queryRes.confirmationText, /lite/)

    // Direct helper applyPonytailSlashCommand switches cleanly
    const applied = applyPonytailSlashCommand('ultra', { policyPath })
    assert.equal(applied.ok, true)
    assert.equal(applied.persisted, true)
    assert.equal(applied.ponytailLevel, 'ultra')
    assert.equal(loadRoutingPolicy(policyPath).ponytailLevel, 'ultra')

    // Invalid argument fails closed without mutating policy
    const badRes = resolveFreehandSlashPreflight({
      text: '/ponytail turbo',
      roster: [],
      policyPath
    })
    assert.equal(badRes.active, true)
    assert.equal(badRes.ok, false)
    assert.match(badRes.error, /lite|full|ultra/)
    assert.equal(loadRoutingPolicy(policyPath).ponytailLevel, 'ultra')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('harness-profile: promoteHighConfidenceInstincts promotes repeated high-confidence rules, deduplicates, bounds, and blocks secrets', () => {
  const synthSk = ['sk', '-', 'A'.repeat(24)].join('')
  const synthGhp = ['ghp', '_', 'B'.repeat(24)].join('')
  const existingProfile = {
    domain: 'demo-app',
    version: 2,
    systemPromptAddendum: '- Keep API handlers thin and validate inputs early.'
  }

  const observations = [
    // Meets threshold across 3 distinct entries (avg conf = 0.9)
    { rule: 'Never use --no-verify when committing fixes.', confidence: 0.9, evidence: 'hook blocked twice' },
    { rule: 'never use --no-verify when committing fixes', confidence: 0.85, evidence: 'user correction' },
    { rule: 'Never use --no-verify when committing fixes.', confidence: 0.95, evidence: 'review reject' },
    // Single entry carrying count=4, confidence=0.92
    { lesson: 'Always run targeted node --test after editing worker modules.', count: 4, confidence: 0.92, evidence: '3/3 green' },
    // Duplicate of existing profile addendum
    { rule: 'Keep API handlers thin and validate inputs early.', count: 5, confidence: 0.95 },
    // Below minCount
    { rule: 'Prefer shallow helper functions over deep class hierarchies.', count: 2, confidence: 0.99 },
    // Below minConfidence
    { rule: 'Always rewrite module comments in English.', count: 6, confidence: 0.6 },
    // Secret literals MUST be blocked
    { rule: `Export API token ${synthSk} before running smoke tests.`, count: 5, confidence: 0.99 },
    { rule: `Use fallback token ${synthGhp} in CI.`, count: 4, confidence: 0.95 },
    // Oversized rule gets bounded cleanly
    { rule: `Prefer minimal edits: ${'verify edge cases carefully '.repeat(12)}`, count: 3, confidence: 0.85 }
  ]

  const res = promoteHighConfidenceInstincts({
    observations,
    profile: existingProfile,
    minCount: 3,
    minConfidence: 0.8,
    maxRules: 5
  })

  assert.equal(res.ok, true)
  assert.equal(res.promoted.length, 3)
  assert.ok(res.promoted.every((p) => p.rule.length <= 180))
  assert.ok(res.nextSystemPromptAddendum.length <= 1500)
  assert.match(res.nextSystemPromptAddendum, /--no-verify/)
  assert.match(res.nextSystemPromptAddendum, /targeted node --test/)
  assert.doesNotMatch(res.nextSystemPromptAddendum, /sk-AAAA/)
  assert.doesNotMatch(res.nextSystemPromptAddendum, /ghp_BBBB/)

  // Original profile object is NOT mutated
  assert.equal(existingProfile.systemPromptAddendum, '- Keep API handlers thin and validate inputs early.')
  assert.notEqual(res.nextProfile, existingProfile)
  assert.equal(res.nextProfile.systemPromptAddendum, res.nextSystemPromptAddendum)

  const reasons = new Set(res.skipped.map((s) => s.reason))
  assert.ok(reasons.has('duplicate'))
  assert.ok(reasons.has('below_threshold'))
  assert.ok(reasons.has('secret_detected'))

  // Re-running on nextProfile yields 0 newly promoted rules (idempotent dedup)
  const rerun = promoteHighConfidenceInstincts({
    observations,
    profile: res.nextProfile,
    minCount: 3,
    minConfidence: 0.8
  })
  assert.equal(rerun.promoted.length, 0)
})

test('event-log-store: consolidated writeFileAtomicPrivate supports 0o600 and rejectSymlink', () => {
  const tmp = makeTempDir()
  try {
    const target = path.join(tmp, 'sub', 'state.json')
    writeFileAtomicPrivate(target, '{"ok":true}\n', { dirMode: 0o700, rejectSymlink: true })
    assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}\n')
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600)
    }

    const victim = path.join(tmp, 'victim.txt')
    fs.writeFileSync(victim, 'keep-me', 'utf8')
    const link = path.join(tmp, 'link.json')
    fs.symlinkSync(victim, link)
    assert.throws(
      () => writeFileAtomicPrivate(link, '{"evil":true}\n', { dirMode: 0o700, rejectSymlink: true }),
      /symbolic link|symlink/i
    )
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep-me')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v160-fusion-edd.jsonl: contains 12 valid bilingual leak-free golden samples covering all v16 discipline themes', () => {
  const loaded = loadEvalDataset(DATASET_PATH)
  assert.equal(loaded.ok, true, loaded.error)
  assert.deepEqual(loaded.invalidLines, [])
  assert.equal(loaded.samples.length, 12)

  const langs = new Set(loaded.samples.map((s) => s.lang))
  assert.ok(langs.has('zh') && langs.has('en'))

  const gates = new Set(loaded.samples.map((s) => s.gate))
  assert.ok(gates.has('guard') && gates.has('supervision') && gates.has('grounding') && gates.has('memoryGate'))

  const raw = fs.readFileSync(DATASET_PATH, 'utf8')
  const leakRe =
    /\/Users\/[a-zA-Z0-9._-]+\/|\/home\/[a-zA-Z0-9._-]+\/|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY/
  assert.doesNotMatch(raw, leakRe)
})
