/**
 * worker/verification/runner.mjs — Layer 2 Deterministic Oracle & Layer 3 Red-Green Verifier (Conductor v10.3)
 *
 * Independent verification runner that NEVER trusts Worker prose summaries:
 *   - Layer 1: Delegates to `auditDiffTamperAndScope` for scope & test-tamper checks.
 *   - Layer 2: Independently executes frozen acceptance commands in an isolated HOME/TMPDIR sandbox
 *     (unsetting `MEMFW_HOME` / `SA_MEMFW_VAULT` so real vaults are never touched) and hashes outputs.
 *   - Layer 3 (optional): Red-Green differential proof (inspired by `memfw-red-green`):
 *     creates a detached temporary worktree at `baseRef`, overlays ONLY the changed test files from `headRef`,
 *     verifies the tests FAIL (RED) without the implementation fix, and PASS (GREEN) on `headRef`.
 *   - Layer 4 (optional): Runs deterministic trajectory audit (`DET-01..DET-08`) on `events.jsonl`.
 *   - Produces a tamper-evident `VerificationReceipt` with `receiptSha256`.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { auditDiffTamperAndScope, normalizeVerificationContract } from './contract.mjs'
import { auditThreadEventsFile } from '../decision/eval-regression.mjs'

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex')
}

function buildIsolatedEnv(baseEnv = process.env, isoHome = '') {
  const env = { ...baseEnv, FORCE_COLOR: '0', NO_COLOR: '1' }
  delete env.MEMFW_HOME
  delete env.SA_MEMFW_VAULT
  if (isoHome) {
    const tmp = path.join(isoHome, 'tmp')
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 })
    env.HOME = isoHome
    env.TMPDIR = tmp
  }
  return env
}

/**
 * Execute one frozen verification command independently via `/bin/sh -c`.
 */
export function runOneOracleCommand(
  { name = 'check', cmd = '', timeoutSec = 300, required = true } = {},
  { cwd, isolatedHome = true, extraEnv = null } = {}
) {
  const startedAt = Date.now()
  let isoDir = ''
  try {
    if (isolatedHome) {
      isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-verify-home-'))
    }
    const env = buildIsolatedEnv({ ...process.env, ...(extraEnv || {}) }, isoDir)
    const res = spawnSync('/bin/sh', ['-c', cmd], {
      cwd: path.resolve(cwd),
      env,
      encoding: 'utf8',
      timeout: Math.max(5, Number(timeoutSec || 300)) * 1000,
      maxBuffer: 16 * 1024 * 1024
    })
    const stdout = String(res.stdout || '')
    const stderr = String(res.stderr || '')
    const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT')
    const exitCode = timedOut ? 124 : res.status ?? 1
    const combined = `${stdout}\n${stderr}`
    return {
      name,
      cmd,
      required: required !== false,
      ok: exitCode === 0 && !res.error,
      exitCode,
      timedOut,
      elapsedMs: Date.now() - startedAt,
      outputSha256: sha256Text(combined),
      stdoutTail: stdout.slice(-1200).trim(),
      stderrTail: stderr.slice(-800).trim(),
      error: res.error ? String(res.error.message || res.error) : null
    }
  } finally {
    if (isoDir) {
      try {
        fs.rmSync(isoDir, { recursive: true, force: true })
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function buildWorktreePythonPath(wtRoot, extraEnv = null) {
  const entries = []
  const srcDir = path.join(wtRoot, 'src')
  if (fs.existsSync(srcDir)) entries.push(srcDir)
  const pkgRoot = path.join(wtRoot, 'packages')
  if (fs.existsSync(pkgRoot)) {
    for (const sub of ['.', 'adapters']) {
      const scanDir = sub === '.' ? pkgRoot : path.join(pkgRoot, sub)
      if (!fs.existsSync(scanDir)) continue
      try {
        for (const ent of fs.readdirSync(scanDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue
          const candidate = path.join(scanDir, ent.name, 'src')
          if (fs.existsSync(candidate)) entries.push(candidate)
        }
      } catch {
        // ignore unreadable package dir
      }
    }
  }
  if (entries.length === 0) return ''
  entries.push(wtRoot)
  const prev = extraEnv?.PYTHONPATH || process.env.PYTHONPATH || ''
  return prev ? `${entries.join(path.delimiter)}${path.delimiter}${prev}` : entries.join(path.delimiter)
}

/**
 * Layer 2 · Run all frozen verification commands independently.
 */
export function runDeterministicVerificationOracle({
  cwd,
  commands = [],
  isolatedHome = true,
  extraEnv = null,
  stopOnRequiredFail = false
} = {}) {
  const resolvedCwd = path.resolve(cwd)
  let effectiveEnv = extraEnv
  if (!extraEnv || !Object.prototype.hasOwnProperty.call(extraEnv, 'PYTHONPATH')) {
    const autoPyPath = buildWorktreePythonPath(resolvedCwd, extraEnv)
    if (autoPyPath) {
      effectiveEnv = { ...(extraEnv || {}), PYTHONPATH: autoPyPath }
    }
  }
  const results = []
  for (const item of commands || []) {
    const r = runOneOracleCommand(item, { cwd: resolvedCwd, isolatedHome, extraEnv: effectiveEnv })
    results.push(r)
    if (stopOnRequiredFail && r.required && !r.ok) break
  }
  const requiredFailed = results.filter((r) => r.required && !r.ok)
  const verdict =
    results.length === 0 ? 'SKIPPED' : requiredFailed.length === 0 ? 'PASS' : 'FAIL'
  return {
    verdict,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results
  }
}

/**
 * Layer 3 · Differential Red-Green Proof (`memfw-red-green` discipline).
 *
 * Proves that regression tests in `testFiles` actually FAIL on `baseRef` (without the fix)
 * and PASS on `headRef` (with the fix), eliminating vacuous always-green tests.
 */
export function runRedGreenDifferentialCheck({
  cwd,
  baseRef,
  headRef = 'HEAD',
  testFiles = [],
  commands = [],
  isolatedHome = true,
  extraEnv = null
} = {}) {
  if (!baseRef || !Array.isArray(commands) || commands.length === 0) {
    return { verdict: 'SKIPPED', reason: 'not_configured', baseRed: null, headGreen: null }
  }
  const repoPath = path.resolve(cwd)
  const filesToOverlay = Array.isArray(testFiles) ? testFiles.filter(Boolean) : []
  if (filesToOverlay.length === 0) {
    return { verdict: 'SKIPPED', reason: 'no_test_files', baseRed: null, headGreen: null }
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-verify-rg-'))
  const baseWt = path.join(tmpBase, 'base-wt')
  try {
    execFileSync('git', ['worktree', 'add', '--detach', baseWt, baseRef], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: 'pipe'
    })
    // Overlay ONLY the candidate regression test files onto the base worktree (never the fix!)
    for (const rel of filesToOverlay) {
      const cleanRel = String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
      if (!cleanRel || cleanRel.includes('..') || path.isAbsolute(cleanRel)) continue
      const srcPath = path.resolve(repoPath, cleanRel)
      const dstPath = path.resolve(baseWt, cleanRel)
      if (!srcPath.startsWith(`${repoPath}${path.sep}`) || !dstPath.startsWith(`${baseWt}${path.sep}`)) {
        continue
      }
      if (!fs.existsSync(srcPath)) continue
      fs.mkdirSync(path.dirname(dstPath), { recursive: true })
      fs.copyFileSync(srcPath, dstPath)
    }

    const cmdSpecs = commands.map((c, idx) =>
      typeof c === 'string'
        ? { name: `rg-${idx + 1}`, cmd: c, timeoutSec: 180, required: true }
        : { name: c.name || `rg-${idx + 1}`, cmd: c.cmd, timeoutSec: c.timeoutSec || 180, required: true }
    )
    const ensurePyPath = (wtRoot) => {
      const auto = buildWorktreePythonPath(wtRoot, extraEnv)
      if (auto) return auto
      const prev = extraEnv?.PYTHONPATH || process.env.PYTHONPATH || ''
      return prev ? `${wtRoot}${path.delimiter}${prev}` : wtRoot
    }

    const baseRun = runDeterministicVerificationOracle({
      cwd: baseWt,
      commands: cmdSpecs,
      isolatedHome,
      extraEnv: { ...(extraEnv || {}), PYTHONPATH: ensurePyPath(baseWt) }
    })
    const headRun = runDeterministicVerificationOracle({
      cwd: repoPath,
      commands: cmdSpecs,
      isolatedHome,
      extraEnv: { ...(extraEnv || {}), PYTHONPATH: ensurePyPath(repoPath) }
    })

    const baseFailedAsExpected = baseRun.verdict === 'FAIL'
    const headPassedAsExpected = headRun.verdict === 'PASS'
    let verdict = 'PASS'
    let reason = 'verified_red_on_base_and_green_on_head'
    if (!headPassedAsExpected) {
      verdict = 'FAIL'
      reason = 'head_not_green'
    } else if (!baseFailedAsExpected) {
      verdict = 'FAIL'
      reason = 'vacuous_test_already_green_on_base'
    }
    return {
      verdict,
      reason,
      baseRef,
      headRef,
      overlaidTestFiles: filesToOverlay,
      baseRed: { verdict: baseRun.verdict, failed: baseRun.failed, total: baseRun.total },
      headGreen: { verdict: headRun.verdict, passed: headRun.passed, total: headRun.total }
    }
  } catch (err) {
    return {
      verdict: 'INCONCLUSIVE',
      reason: `red_green_setup_error: ${String(err?.message || err).slice(0, 200)}`,
      baseRef,
      headRef
    }
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', baseWt], {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: 'pipe'
      })
    } catch {
      // fallback cleanup below
    }
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
}

/**
 * Full 4-layer Verification Pipeline producing a tamper-evident `VerificationReceipt`.
 */
export function runVerificationPipeline({
  cwd = '',
  contract = {},
  eventsPath = '',
  isolatedHome = true,
  extraEnv = null,
  gitDiffText = null,
  changedFiles = null
} = {}) {
  const startedAt = Date.now()
  const cfg = normalizeVerificationContract(contract)

  const l1 =
    cwd || (gitDiffText !== null && changedFiles !== null)
      ? auditDiffTamperAndScope({
          cwd,
          baseRef: cfg.baseRef,
          headRef: cfg.headRef,
          contract: cfg,
          gitDiffText,
          changedFiles
        })
      : { verdict: 'SKIPPED', findings: [], changedFiles: [], stats: { changedCount: 0, findingCount: 0 } }

  // If Layer 1 detected TAMPER_DETECTED, stop fail-closed without certifying untrusted tests
  const l2 =
    l1.verdict === 'TAMPER_DETECTED' || !cwd || cfg.commands.length === 0
      ? { verdict: 'SKIPPED', total: 0, passed: 0, failed: 0, results: [] }
      : runDeterministicVerificationOracle({
          cwd,
          commands: cfg.commands,
          isolatedHome,
          extraEnv
        })

  const l3 =
    l1.verdict === 'TAMPER_DETECTED' || !cwd || cfg.redGreenCommands.length === 0
      ? { verdict: 'SKIPPED', reason: l1.verdict === 'TAMPER_DETECTED' ? 'blocked_by_l1_tamper' : 'not_configured' }
      : runRedGreenDifferentialCheck({
          cwd,
          baseRef: cfg.baseRef,
          headRef: cfg.headRef,
          testFiles: cfg.redGreenTestFiles,
          commands: cfg.redGreenCommands,
          isolatedHome,
          extraEnv
        })

  const l4 = eventsPath
    ? auditThreadEventsFile(eventsPath)
    : { verdict: 'SKIPPED', findings: [], eventCount: 0 }

  let verdict = 'PASS'
  if (l1.verdict === 'TAMPER_DETECTED') {
    verdict = 'TAMPER_DETECTED'
  } else if (l1.verdict === 'SCOPE_VIOLATION') {
    verdict = 'FAIL'
  } else if (l2.verdict === 'FAIL' || l3.verdict === 'FAIL' || l4.verdict === 'FAIL') {
    verdict = 'FAIL'
  } else if (l3.verdict === 'INCONCLUSIVE' || l4.verdict === 'INCONCLUSIVE') {
    verdict = 'INCONCLUSIVE'
  } else if (
    l1.verdict === 'SKIPPED' &&
    l2.verdict === 'SKIPPED' &&
    l3.verdict === 'SKIPPED' &&
    l4.verdict === 'SKIPPED'
  ) {
    verdict = 'INCONCLUSIVE'
  }

  const body = {
    schemaVersion: 1,
    verdict,
    mode: cfg.mode,
    cwd: cwd ? path.resolve(cwd) : '',
    baseRef: cfg.baseRef || null,
    headRef: cfg.headRef || 'HEAD',
    createdAt: Date.now(),
    elapsedMs: Date.now() - startedAt,
    layers: {
      tamperAndScope: l1,
      oracle: l2,
      redGreen: l3,
      traceAudit: l4
    }
  }
  const receiptSha256 = sha256Text(JSON.stringify(body))
  return { ...body, receiptSha256 }
}

export function writeVerificationReceipt(receipt, outPath) {
  const target = path.resolve(outPath)
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, target)
  return target
}

export function formatVerificationReceiptMarkdown(receipt) {
  if (!receipt || typeof receipt !== 'object') return 'Verification receipt unavailable.'
  const l1 = receipt.layers?.tamperAndScope || {}
  const l2 = receipt.layers?.oracle || {}
  const l3 = receipt.layers?.redGreen || {}
  const l4 = receipt.layers?.traceAudit || {}
  const lines = [
    `## Verification Receipt · **${receipt.verdict}**`,
    `- Receipt SHA-256: \`${String(receipt.receiptSha256 || '').slice(0, 16)}\` · Elapsed: ${receipt.elapsedMs || 0}ms`,
    `- **L1 Scope & Tamper**: \`${l1.verdict || 'SKIPPED'}\` (files=${l1.stats?.changedCount ?? 0}, findings=${l1.findings?.length ?? 0})`,
    `- **L2 Deterministic Oracle**: \`${l2.verdict || 'SKIPPED'}\` (${l2.passed ?? 0}/${l2.total ?? 0} passed)`,
    `- **L3 Red-Green Differential**: \`${l3.verdict || 'SKIPPED'}\`${l3.reason ? ` (${l3.reason})` : ''}`,
    `- **L4 Trajectory Audit (DET-01..08)**: \`${l4.verdict || 'SKIPPED'}\` (events=${l4.eventCount ?? 0}, findings=${l4.findings?.length ?? 0})`
  ]
  for (const f of [...(l1.findings || []), ...(l4.findings || [])].slice(0, 10)) {
    lines.push(`  - [${f.code || f.ruleId}] ${f.file ? `${f.file}: ` : ''}${f.message}`)
  }
  for (const r of (l2.results || []).filter((x) => !x.ok)) {
    lines.push(`  - [L2 FAIL] \`${r.name}\` (exit=${r.exitCode}): ${r.stderrTail || r.stdoutTail || r.error || 'failed'}`.slice(0, 260))
  }
  return lines.join('\n')
}
