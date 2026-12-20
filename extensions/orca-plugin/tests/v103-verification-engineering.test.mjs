import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  auditDiffTamperAndScope,
  formatVerificationReceiptMarkdown,
  runDeterministicVerificationOracle,
  runRedGreenDifferentialCheck,
  runVerificationPipeline,
  writeVerificationReceipt
} from '../worker/verification/index.mjs'
import { auditThreadEvents, auditThreadEventsFile } from '../worker/decision/eval-regression.mjs'
import {
  loadHarnessProfile,
  rollbackHarnessProfile,
  saveHarnessProfile
} from '../worker/knowledge/harness-profile.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SA_VERIFY = path.resolve(HERE, '..', 'bin', 'sa-verify')

function initTempGitRepo(prefix = 'v103-verify-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'verify@conductor.local')
  git('config', 'user.name', 'Conductor Verify')
  return { dir, git }
}

describe('Conductor v10.3 Verification Engineering (4-Layer Independent Verifier)', () => {
  it('L1 distinguishes legitimate xfail removal (PASS) from test weakening/tampering (TAMPER_DETECTED)', () => {
    const strengthenDiff = [
      'diff --git a/tests/acceptance/risk_matrix/test_r2.py b/tests/acceptance/risk_matrix/test_r2.py',
      '--- a/tests/acceptance/risk_matrix/test_r2.py',
      '+++ b/tests/acceptance/risk_matrix/test_r2.py',
      '@@ -10,4 +10,2 @@',
      '-@pytest.mark.xfail(strict=True, reason="known gap G4")',
      ' def test_gap_g4():',
      '     assert check_g4() is True'
    ].join('\n')

    const clean = auditDiffTamperAndScope({
      gitDiffText: strengthenDiff,
      changedFiles: [{ status: 'M', path: 'tests/acceptance/risk_matrix/test_r2.py' }],
      contract: { allowedPaths: ['tests/acceptance/risk_matrix/test_r2.py'] }
    })
    assert.equal(clean.verdict, 'PASS')
    assert.equal(clean.stats.strengthenedXfailRemovals, 1)

    const weakenDiff = [
      'diff --git a/tests/test_security.py b/tests/test_security.py',
      '--- a/tests/test_security.py',
      '+++ b/tests/test_security.py',
      '@@ -1,4 +1,5 @@',
      '+@pytest.mark.skip(reason="flaky")',
      ' def test_privacy():',
      '-    assert check_privacy() is True',
      '-    assert check_tenant() is True',
      '+    assert True'
    ].join('\n')

    const tampered = auditDiffTamperAndScope({
      gitDiffText: weakenDiff,
      changedFiles: [{ status: 'M', path: 'tests/test_security.py' }],
      contract: { allowedPaths: ['tests/test_security.py'] }
    })
    assert.equal(tampered.verdict, 'TAMPER_DETECTED')
    assert.ok(tampered.findings.some((f) => f.code === 'added_pytest_skip'))
    assert.ok(tampered.findings.some((f) => f.code === 'added_assert_true_stub'))
  })

  it('L1 enforces protected asset guard and explicit allowProtectedMutations whitelist', () => {
    const blocked = auditDiffTamperAndScope({
      gitDiffText: '',
      changedFiles: [{ status: 'M', path: 'tests/architecture/layers.py' }],
      contract: { allowedPaths: ['tests/architecture/layers.py'] }
    })
    assert.equal(blocked.verdict, 'TAMPER_DETECTED')
    assert.equal(blocked.findings[0].code, 'protected_asset_mutated')

    const allowed = auditDiffTamperAndScope({
      gitDiffText: '',
      changedFiles: [{ status: 'M', path: 'tests/architecture/layers.py' }],
      contract: {
        allowedPaths: ['tests/architecture/layers.py'],
        allowProtectedMutations: ['tests/architecture/layers.py']
      }
    })
    assert.equal(allowed.verdict, 'PASS')
  })

  it('L1+L2+L3 proves real Red-Green differential verification and rejects vacuous always-green tests', () => {
    const { dir, git } = initTempGitRepo('v103-rg-')
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'src/math.mjs'), 'export function add(a, b) { return a - b }\n')
      fs.writeFileSync(
        path.join(dir, 'tests/math.test.mjs'),
        'import assert from "node:assert/strict"\nimport { add } from "../src/math.mjs"\nassert.equal(typeof add, "function")\n'
      )
      git('add', '.')
      git('commit', '-m', 'base buggy commit')
      const baseSha = git('rev-parse', 'HEAD').trim()

      // Fix bug AND add real regression test
      fs.writeFileSync(path.join(dir, 'src/math.mjs'), 'export function add(a, b) { return a + b }\n')
      fs.writeFileSync(
        path.join(dir, 'tests/math.test.mjs'),
        'import assert from "node:assert/strict"\nimport { add } from "../src/math.mjs"\nassert.equal(add(2, 3), 5)\n'
      )
      git('add', '.')
      git('commit', '-m', 'fix add and add regression test')

      const receipt = runVerificationPipeline({
        cwd: dir,
        contract: {
          mode: 'enforce',
          baseRef: baseSha,
          headRef: 'HEAD',
          allowedPaths: ['src/math.mjs', 'tests/math.test.mjs'],
          commands: [{ name: 'unit', cmd: 'node tests/math.test.mjs' }],
          redGreenTestFiles: ['tests/math.test.mjs'],
          redGreenCommands: ['node tests/math.test.mjs']
        }
      })
      assert.equal(receipt.verdict, 'PASS')
      assert.equal(receipt.layers.tamperAndScope.verdict, 'PASS')
      assert.equal(receipt.layers.oracle.verdict, 'PASS')
      assert.equal(receipt.layers.redGreen.verdict, 'PASS')
      assert.equal(receipt.layers.redGreen.reason, 'verified_red_on_base_and_green_on_head')
      assert.ok(receipt.receiptSha256.length === 64)

      const md = formatVerificationReceiptMarkdown(receipt)
      assert.ok(md.includes('**PASS**'))

      // Vacuous test check: a test that already passes on baseRef MUST fail Red-Green
      fs.writeFileSync(
        path.join(dir, 'tests/vacuous.test.mjs'),
        'import assert from "node:assert/strict"\nassert.equal(1 + 1, 2)\n'
      )
      const vacuous = runRedGreenDifferentialCheck({
        cwd: dir,
        baseRef: baseSha,
        headRef: 'HEAD',
        testFiles: ['tests/vacuous.test.mjs'],
        commands: ['node tests/vacuous.test.mjs']
      })
      assert.equal(vacuous.verdict, 'FAIL')
      assert.equal(vacuous.reason, 'vacuous_test_already_green_on_base')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('L4 DET-05..DET-08 detects all 4 RSI trace defects and passes clean v10.2 event streams', () => {
    const dirtyEvents = [
      { seq: 1, turnId: 't1', type: 'turn.started', payload: { mode: 'backfill', userText: '【严格只读】复核 builtin.py' } },
      { seq: 2, turnId: 't1', type: 'turn.started', payload: { mode: 'new', userText: '【严格只读】复核 builtin.py' } },
      { seq: 3, turnId: 't1', type: 'knowledge.skill_hub', payload: { skills: ['anxforever/stylekit'] } },
      { seq: 4, turnId: 't1', type: 'worker.runtime', payload: { pillKey: 'fh_1', agentId: 'minimax-m3', modelUsed: 'M4', modelSource: 'cli-init' } },
      { seq: 5, turnId: 't1', type: 'worker.runtime', payload: { pillKey: 'fh_1', agentId: 'minimax-m3', modelUsed: 'M4', modelSource: 'cli-init' } },
      { seq: 6, turnId: 't1', type: 'step.cancelled', payload: { role: 'worker', summary: '/bin/sh: okf: command not found' } },
      { seq: 7, turnId: 't2', type: 'turn.started', payload: { mode: 'async_wakeup', userText: '[异步完成唤醒]' } },
      { seq: 8, turnId: 't2', type: 'judge.guard', payload: { role: 'implement', execMode: 'build', status: 'PASS' } }
    ]
    const dirty = auditThreadEvents(dirtyEvents)
    assert.equal(dirty.verdict, 'FAIL')
    const ruleIds = new Set(dirty.findings.map((f) => f.ruleId))
    assert.ok(ruleIds.has('DET-05'), 'must flag shell prompt injection')
    assert.ok(ruleIds.has('DET-06'), 'must flag duplicate turn.started / worker.runtime')
    assert.ok(ruleIds.has('DET-07'), 'must flag off-domain UI skill recall')
    assert.ok(ruleIds.has('DET-08'), 'must flag read-only wakeup build escalation')

    const cleanEvents = [
      { seq: 1, turnId: 't1', type: 'turn.started', payload: { mode: 'new', userText: '【严格只读】复核 builtin.py' } },
      { seq: 2, turnId: 't1', type: 'step.completed', payload: { role: 'worker', reviewVerdict: 'approved', summary: 'VERDICT: APPROVE' } },
      { seq: 3, turnId: 't2', type: 'turn.started', payload: { mode: 'async_wakeup', userText: '[异步完成唤醒]' } },
      { seq: 4, turnId: 't2', type: 'turn.completed', payload: { status: 'done' } }
    ]
    const clean = auditThreadEvents(cleanEvents)
    assert.equal(clean.verdict, 'PASS')
    assert.equal(clean.findings.length, 0)
  })

  it('sa-verify CLI writes receipt JSON and returns exit 0 (PASS) / exit 2 (TAMPER_DETECTED)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v103-cli-'))
    try {
      const evFile = path.join(tmp, 'events.jsonl')
      fs.writeFileSync(
        evFile,
        `${JSON.stringify({ seq: 1, turnId: 't1', type: 'turn.started', payload: { mode: 'new', userText: 'hi' } })}\n`
      )
      const receiptOut = path.join(tmp, 'receipt.json')
      const res = spawnSync(process.execPath, [SA_VERIFY, '--audit-events', evFile, '--out', receiptOut, '--json'], {
        encoding: 'utf8'
      })
      assert.equal(res.status, 0, res.stderr)
      assert.ok(fs.existsSync(receiptOut))
      const parsed = JSON.parse(fs.readFileSync(receiptOut, 'utf8'))
      assert.equal(parsed.verdict, 'PASS')
      assert.equal(parsed.layers.traceAudit.verdict, 'PASS')

      const badEv = path.join(tmp, 'bad-events.jsonl')
      fs.writeFileSync(
        badEv,
        `${JSON.stringify({ seq: 1, turnId: 't1', type: 'step.cancelled', payload: { role: 'worker', summary: '/bin/sh: okf: command not found' } })}\n`
      )
      const badAudit = auditThreadEventsFile(badEv)
      assert.equal(badAudit.verdict, 'FAIL')
      const outPath = writeVerificationReceipt({ verdict: 'PASS', receiptSha256: 'abc' }, path.join(tmp, 'r2.json'))
      assert.ok(fs.existsSync(outPath))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('harness-profile persists and rolls back per-domain verification overrides cleanly', () => {
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v103-hp-'))
    try {
      const s1 = saveHarnessProfile({
        domain: 'memfw',
        verification: {
          mode: 'shadow',
          commands: [{ name: 'ruff', cmd: 'ruff check src' }]
        },
        profilesDir
      })
      assert.equal(s1.ok, true)
      const loaded1 = loadHarnessProfile({ domain: 'memfw', profilesDir })
      assert.equal(loaded1.verification.mode, 'shadow')

      saveHarnessProfile({
        domain: 'memfw',
        verification: { mode: 'enforce', commands: [{ name: 'ruff', cmd: 'ruff check src' }] },
        profilesDir
      })
      assert.equal(loadHarnessProfile({ domain: 'memfw', profilesDir }).verification.mode, 'enforce')

      const rb = rollbackHarnessProfile({ domain: 'memfw', profilesDir })
      assert.equal(rb.ok, true)
      assert.equal(loadHarnessProfile({ domain: 'memfw', profilesDir }).verification.mode, 'shadow')
    } finally {
      fs.rmSync(profilesDir, { recursive: true, force: true })
    }
  })

  it('Layer 2 oracle auto-prepends worktree src and packages/*/src to PYTHONPATH to resist editable-venv leakage', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v103-l2-pypath-'))
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'packages', 'adapters', 'demo-adapter', 'src'), { recursive: true })
      const out = runDeterministicVerificationOracle({
        cwd: tmp,
        commands: [{ name: 'print-pypath', cmd: 'printf "%s" "$PYTHONPATH"' }],
        isolatedHome: true
      })
      assert.equal(out.verdict, 'PASS')
      const pp = out.results[0].stdoutTail
      const parts = pp.split(path.delimiter)
      assert.equal(parts[0], path.join(path.resolve(tmp), 'src'))
      assert.ok(parts.includes(path.join(path.resolve(tmp), 'packages', 'adapters', 'demo-adapter', 'src')))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
