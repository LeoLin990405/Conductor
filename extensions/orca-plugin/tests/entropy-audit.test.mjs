/**
 * tests/entropy-audit.test.mjs — Conductor v12.1 Static Repo Entropy Audit
 * & Cold-Storage Skill Hub 5-Dimension Regression Gate Tests
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_SKILL_MAX_BYTES,
  auditRepoEntropy,
  evaluateSkillRegressionGate,
  formatEntropyReport
} from '../worker/verification/index.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const SA_ENTROPY = path.resolve(HERE, '..', 'bin', 'sa-entropy')

function makeFixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v121-entropy-'))
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return dir
}

describe('Conductor v12.1 Static Repo Entropy Audit (auditRepoEntropy)', () => {
  it('detects unreferenced exports with exact file/line/symbol/evidence while sparing referenced exports, barrels, and entrypoints', () => {
    const dir = makeFixtureRepo({
      'worker/mod.mjs': [
        'export function usedBySibling(x) { return x + 1 }',
        'export const usedByTest = 42',
        'export let usedByCli = "ready"',
        'export function deadExportFn(a) { return a * 2 }',
        'export const DEAD_EXPORT_CONST = "orphan"',
        'export class DeadExportClass {}',
        'const templateTrap = `',
        'export const fakeInsideTemplate = 1',
        '`',
        'void templateTrap',
        ''
      ].join('\n'),
      'worker/sibling.mjs': [
        'import { usedBySibling } from "./mod.mjs"',
        'export function runSibling() { return usedBySibling(1) }',
        ''
      ].join('\n'),
      'worker/index.mjs': [
        'export { deadExportFn, usedBySibling, usedByTest, usedByCli } from "./mod.mjs"',
        'export const barrelOwnExport = true',
        ''
      ].join('\n'),
      'worker/main.mjs': [
        'import { runSibling } from "./sibling.mjs"',
        'export const mainEntryExport = runSibling()',
        ''
      ].join('\n'),
      'tests/mod.test.mjs': [
        'import { usedByTest } from "../worker/index.mjs"',
        'console.log(usedByTest)',
        ''
      ].join('\n'),
      'bin/sa-demo': [
        '#!/usr/bin/env node',
        'import { usedByCli } from "../worker/index.mjs"',
        'console.log(usedByCli)',
        ''
      ].join('\n')
    })

    try {
      const report = auditRepoEntropy({ cwd: dir, scanDirs: ['worker'] })
      assert.equal(report.ok, true)

      const unref = report.findings.filter((f) => f.kind === 'unreferenced_export')
      const symbols = unref.map((f) => f.symbol).sort()
      assert.deepEqual(symbols, ['DEAD_EXPORT_CONST', 'DeadExportClass', 'deadExportFn'])

      const fnFinding = unref.find((f) => f.symbol === 'deadExportFn')
      assert.equal(fnFinding.file, 'worker/mod.mjs')
      assert.equal(fnFinding.line, 4)
      assert.match(fnFinding.evidence, /0 cross-file references/)

      const constFinding = unref.find((f) => f.symbol === 'DEAD_EXPORT_CONST')
      assert.equal(constFinding.file, 'worker/mod.mjs')
      assert.equal(constFinding.line, 5)

      const classFinding = unref.find((f) => f.symbol === 'DeadExportClass')
      assert.equal(classFinding.file, 'worker/mod.mjs')
      assert.equal(classFinding.line, 6)

      // Distinguished metrics: 3 repo-unreferenced vs 5 scan-dir-unreferenced (usedByTest + usedByCli + 3 dead)
      assert.equal(report.dimensions.unreferencedExports.unreferencedAcrossScannedRepo, 3)
      assert.equal(report.dimensions.unreferencedExports.unreferencedInScanDirs, 5)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects oversized files above maxFileLines with exact line count and excess evidence', () => {
    const bigLines = Array.from({ length: 120 }, (_, i) => `const line_${i} = ${i}`).join('\n') + '\n'
    const smallLines = Array.from({ length: 40 }, (_, i) => `const ok_${i} = ${i}`).join('\n') + '\n'
    const dir = makeFixtureRepo({
      'worker/big.mjs': bigLines,
      'worker/small.mjs': smallLines
    })

    try {
      const report = auditRepoEntropy({ cwd: dir, scanDirs: ['worker'], maxFileLines: 80 })
      assert.equal(report.summary.oversizedFiles, 1)
      const finding = report.findings.find((f) => f.kind === 'oversized_file')
      assert.ok(finding)
      assert.equal(finding.file, 'worker/big.mjs')
      assert.equal(finding.line, 1)
      assert.equal(finding.symbol, 'big.mjs')
      assert.equal(finding.severity, 'high')
      assert.match(finding.evidence, /120 lines exceeds maxFileLines=80/)
      assert.match(finding.evidence, /1\.5x limit/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects duplicate normalized function bodies (>= 8 non-empty lines) across files with partner evidence', () => {
    const dir = makeFixtureRepo({
      'worker/alpha.mjs': [
        'export function computeAlphaScore(items) {',
        '  // Alpha comment should be stripped during normalization',
        '  let total = 0',
        '  let count = 0',
        '  for (const item of items) {',
        '    if (!item || typeof item.value !== "number") continue',
        '    const weighted = item.value * (item.weight || 1)',
        '    total += weighted',
        '    count += 1',
        '  }',
        '  if (count === 0) return 0',
        '  return Number((total / count).toFixed(2))',
        '}',
        'export function tinyA(x) {',
        '  const y = x + 1',
        '  return y * 2',
        '}',
        ''
      ].join('\n'),
      'worker/beta.mjs': [
        'import { computeAlphaScore, tinyA } from "./alpha.mjs"',
        'export const computeBetaScore = (items) => {',
        '    let total = 0',
        '',
        '    /* Block comment ignored during normalization */',
        '    let count = 0',
        '    for (const item of items) {',
        '      if (!item || typeof item.value !== "number") continue',
        '      const weighted = item.value * (item.weight || 1)',
        '      total += weighted',
        '      count += 1',
        '    }',
        '    if (count === 0) return 0',
        '    return Number((total / count).toFixed(2))',
        '}',
        'export function tinyB(x) {',
        '  const y = x + 1',
        '  return y * 2',
        '}',
        'export function callAll() { return computeAlphaScore([]) + computeBetaScore([]) + tinyA(1) + tinyB(1) }',
        ''
      ].join('\n'),
      'worker/main.mjs': [
        'import { callAll } from "./beta.mjs"',
        'console.log(callAll())',
        ''
      ].join('\n')
    })

    try {
      const report = auditRepoEntropy({ cwd: dir, scanDirs: ['worker'] })
      assert.equal(report.summary.duplicateBlocks, 1)
      const dup = report.findings.find((f) => f.kind === 'duplicate_function')
      assert.ok(dup)
      assert.equal(dup.file, 'worker/alpha.mjs')
      assert.equal(dup.line, 1)
      assert.equal(dup.symbol, 'computeAlphaScore')
      assert.match(dup.evidence, /worker\/beta\.mjs:2:computeBetaScore/)
      assert.match(dup.evidence, /sha256:[a-f0-9]{12}/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects >= 15-line commented dead code blocks while sparing JSDoc docblocks and prose headers', () => {
    const dir = makeFixtureRepo({
      'worker/legacy.mjs': [
        '/**',
        ' * Legitimate JSDoc docblock with more than 15 lines and an example.',
        ' * Describes the architecture of the legacy adapter.',
        ' *',
        ' * @param {string} input - raw input string',
        ' * @param {object} options - execution options',
        ' * @param {boolean} options.strict - strict mode flag',
        ' * @param {number} options.retries - max retry attempts',
        ' * @returns {object} normalized payload',
        ' * @example',
        ' * const result = parseLegacy("abc", { strict: true })',
        ' * if (result.ok) {',
        ' *   console.log(result.value)',
        ' * }',
        ' * return result',
        ' * @see https://example.invalid/docs',
        ' */',
        '// Architecture overview banner:',
        '// This module handles legacy event adaptation across workers.',
        '// Every incoming payload is validated before persistence.',
        '// Line four of pure prose explanation without code syntax.',
        '// Line five of pure prose explanation without code syntax.',
        '// Line six of pure prose explanation without code syntax.',
        '// Line seven of pure prose explanation without code syntax.',
        '// Line eight of pure prose explanation without code syntax.',
        '// Line nine of pure prose explanation without code syntax.',
        '// Line ten of pure prose explanation without code syntax.',
        '// Line eleven of pure prose explanation without code syntax.',
        '// Line twelve of pure prose explanation without code syntax.',
        '// Line thirteen of pure prose explanation without code syntax.',
        '// Line fourteen of pure prose explanation without code syntax.',
        '// Line fifteen of pure prose explanation without code syntax.',
        '// Line sixteen of pure prose explanation without code syntax.',
        'export const LEGACY_VERSION = 1',
        '',
        '// function deadLegacyPipeline(records) {',
        '//   const out = []',
        '//   let skipped = 0',
        '//   for (const rec of records) {',
        '//     if (!rec || !rec.id) {',
        '//       skipped += 1',
        '//       continue',
        '//     }',
        '//     const normalized = rec.id.trim().toLowerCase()',
        '//     if (normalized.length > 0) {',
        '//       out.push({ id: normalized, active: true })',
        '//     }',
        '//   }',
        '//   console.log("skipped", skipped)',
        '//   return out',
        '// }',
        'export function liveHelper(v) { return v }',
        '/*',
        ' * function deadBlockComment(items) {',
        ' *   const result = []',
        ' *   let count = 0',
        ' *   for (const x of items) {',
        ' *     if (x > 0) {',
        ' *       result.push(x * 2)',
        ' *       count += 1',
        ' *     }',
        ' *   }',
        ' *   if (count === 0) {',
        ' *     return []',
        ' *   }',
        ' *   const summary = result.map((n) => n + 1)',
        ' *   return summary',
        ' * }',
        ' */',
        ''
      ].join('\n'),
      'worker/main.mjs': 'import { liveHelper, LEGACY_VERSION } from "./legacy.mjs"\nconsole.log(liveHelper(LEGACY_VERSION))\n'
    })

    try {
      const report = auditRepoEntropy({ cwd: dir, scanDirs: ['worker'] })
      assert.equal(report.summary.commentedCodeBlocks, 2)
      const blocks = report.findings.filter((f) => f.kind === 'commented_code_block')
      assert.equal(blocks.length, 2)
      assert.equal(blocks[0].file, 'worker/legacy.mjs')
      assert.equal(blocks[0].line, 53) // 17-line /* */ block has higher impact than 16-line // block
      assert.equal(blocks[1].line, 36)
      for (const b of blocks) {
        assert.match(b.evidence, /consecutive commented lines/)
        assert.ok(b.symbol.startsWith('legacy.mjs:L'))
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('produces 100% deterministic byte-identical results across repeated runs and monotonic health scores', () => {
    const cleanDir = makeFixtureRepo({
      'worker/a.mjs': 'export function add(x, y) { return x + y }\n',
      'worker/main.mjs': 'import { add } from "./a.mjs"\nconsole.log(add(1, 2))\n'
    })
    const dirtyDir = makeFixtureRepo({
      'worker/a.mjs': [
        'export function add(x, y) { return x + y }',
        'export const deadA = 1',
        'export const deadB = 2',
        ''
      ].join('\n'),
      'worker/main.mjs': 'import { add } from "./a.mjs"\nconsole.log(add(1, 2))\n'
    })

    try {
      const clean1 = auditRepoEntropy({ cwd: cleanDir, scanDirs: ['worker'] })
      const clean2 = auditRepoEntropy({ cwd: cleanDir, scanDirs: ['worker'] })
      assert.equal(clean1.score, 100)
      assert.equal(clean1.grade, 'A')
      assert.equal(clean1.findings.length, 0)
      assert.equal(JSON.stringify(clean1), JSON.stringify(clean2))

      const dirty1 = auditRepoEntropy({ cwd: dirtyDir, scanDirs: ['worker'] })
      const dirty2 = auditRepoEntropy({ cwd: dirtyDir, scanDirs: ['worker'] })
      assert.equal(JSON.stringify(dirty1), JSON.stringify(dirty2))
      assert.ok(dirty1.score < clean1.score, `expected dirty score ${dirty1.score} < clean score ${clean1.score}`)
      assert.match(formatEntropyReport(dirty1), /Health Score:/)
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true })
      fs.rmSync(dirtyDir, { recursive: true, force: true })
    }
  })

  it('fails closed on nonexistent cwd, missing scanDirs, and empty/0-file scan directories instead of awarding score 100 / Grade A', () => {
    const missingRoot = path.join(os.tmpdir(), `v121-entropy-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const missingReport = auditRepoEntropy({ cwd: missingRoot, scanDirs: ['worker'] })
    assert.equal(missingReport.ok, false)
    assert.equal(missingReport.status, 'invalid_target')
    assert.equal(missingReport.score, null)
    assert.equal(missingReport.grade, 'N/A')
    assert.equal(missingReport.scannedFiles, 0)
    assert.ok(typeof missingReport.error === 'string' && missingReport.error.length > 0)
    assert.deepEqual(missingReport.missingScanDirs, ['worker'])
    assert.deepEqual(missingReport.readErrors, [])
    assert.match(formatEntropyReport(missingReport), /FAILED \(invalid_target\)/)

    // Empty / 0-scannable-file directory
    const emptyDir = makeFixtureRepo({
      'worker/README.md': '# Not a JS/MJS file\n'
    })
    try {
      const emptyReport = auditRepoEntropy({ cwd: emptyDir, scanDirs: ['worker'] })
      assert.equal(emptyReport.ok, false)
      assert.equal(emptyReport.status, 'insufficient_coverage')
      assert.equal(emptyReport.score, null)
      assert.equal(emptyReport.grade, 'N/A')
      assert.equal(emptyReport.scannedFiles, 0)
      assert.deepEqual(emptyReport.missingScanDirs, [])
      assert.match(formatEntropyReport(emptyReport), /FAILED \(insufficient_coverage\)/)

      // All scanDirs missing inside an existing cwd
      const missingScanDirReport = auditRepoEntropy({ cwd: emptyDir, scanDirs: ['nonexistent-dir'] })
      assert.equal(missingScanDirReport.ok, false)
      assert.equal(missingScanDirReport.status, 'insufficient_coverage')
      assert.equal(missingScanDirReport.score, null)
      assert.equal(missingScanDirReport.grade, 'N/A')
      assert.equal(missingScanDirReport.scannedFiles, 0)
      assert.deepEqual(missingScanDirReport.missingScanDirs, ['nonexistent-dir'])
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true })
    }

    // Partial missing scanDirs on an otherwise valid repo exposes missingScanDirs cleanly while ok: true
    const partialDir = makeFixtureRepo({
      'worker/ok.mjs': 'export const okVal = 1\n',
      'worker/main.mjs': 'import { okVal } from "./ok.mjs"\nconsole.log(okVal)\n'
    })
    try {
      const partialReport = auditRepoEntropy({ cwd: partialDir, scanDirs: ['worker', 'does-not-exist'] })
      assert.equal(partialReport.ok, true)
      assert.equal(partialReport.status, 'ok')
      assert.deepEqual(partialReport.missingScanDirs, ['does-not-exist'])
      assert.deepEqual(partialReport.readErrors, [])
      assert.match(formatEntropyReport(partialReport), /missing scan dirs: does-not-exist/)
    } finally {
      fs.rmSync(partialDir, { recursive: true, force: true })
    }
  })
})

describe('Conductor v12.1 Skill Hub 5-Dimension AND Regression Gate (evaluateSkillRegressionGate)', () => {
  const VALID_SKILL_MD = [
    '---',
    'name: sqlite-busy-recovery',
    'description: Retry SQLITE_BUSY write locks with exponential backoff and WAL checkpoints.',
    '---',
    '',
    '# SQLITE_BUSY Recovery',
    '',
    'Always retry transient `SQLITE_BUSY` errors up to 5 times with jittered backoff.',
    ''
  ].join('\n')

  it('returns PASS when all 5 dimensions satisfy gate criteria (both PASS and WARN security verdicts)', () => {
    const passRes = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: VALID_SKILL_MD,
      securityResult: { verdict: 'PASS' },
      domainRecallDelta: 0.12,
      offDomainRecallDelta: -0.02,
      maxBytes: DEFAULT_SKILL_MAX_BYTES
    })
    assert.equal(passRes.verdict, 'PASS')
    assert.equal(passRes.ok, true)
    assert.deepEqual(passRes.failedDimensions, [])
    assert.deepEqual(passRes.blockingReasons, [])
    assert.equal(passRes.passedDimensions.length, 5)

    const warnRes = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: VALID_SKILL_MD,
      securityResult: { verdict: 'WARN' },
      domainRecallDelta: 0,
      offDomainRecallDelta: 0
    })
    assert.equal(warnRes.verdict, 'PASS')
    assert.equal(warnRes.ok, true)
  })

  it('fails closed when dimension 1 (formatValid) fails', () => {
    const missingFm = evaluateSkillRegressionGate({
      skillName: 'bad-skill',
      candidateContent: '# No Frontmatter Here\nJust body text.',
      securityResult: { verdict: 'PASS' },
      domainRecallDelta: 0.1,
      offDomainRecallDelta: 0
    })
    assert.equal(missingFm.verdict, 'FAIL')
    assert.deepEqual(missingFm.failedDimensions, ['formatValid'])
    assert.match(missingFm.blockingReasons[0], /frontmatter/i)

    const emptyBody = evaluateSkillRegressionGate({
      skillName: 'empty-body',
      candidateContent: '---\nname: empty-body\ndescription: has frontmatter only\n---\n   \n',
      securityResult: { verdict: 'PASS' },
      domainRecallDelta: 0.1,
      offDomainRecallDelta: 0
    })
    assert.equal(emptyBody.verdict, 'FAIL')
    assert.deepEqual(emptyBody.failedDimensions, ['formatValid'])
    assert.match(emptyBody.blockingReasons[0], /empty/i)
  })

  it('fails closed when dimension 2 (securitySafe) is BLOCK or missing/null', () => {
    const blocked = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: VALID_SKILL_MD,
      securityResult: { verdict: 'BLOCK', reason: 'exfiltrates ~/.ssh' },
      domainRecallDelta: 0.2,
      offDomainRecallDelta: 0
    })
    assert.equal(blocked.verdict, 'FAIL')
    assert.deepEqual(blocked.failedDimensions, ['securitySafe'])
    assert.match(blocked.blockingReasons[0], /BLOCK/)
    assert.match(blocked.blockingReasons[0], /exfiltrates/)

    const omitted = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: VALID_SKILL_MD,
      domainRecallDelta: 0.2,
      offDomainRecallDelta: 0
    })
    assert.equal(omitted.verdict, 'FAIL')
    assert.deepEqual(omitted.failedDimensions, ['securitySafe'])
    assert.match(omitted.blockingReasons[0], /missing securityResult/)
  })

  it('fails when dimension 3 (domainRecallNonRegressing) regresses (< 0)', () => {
    const res = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: VALID_SKILL_MD,
      securityResult: { verdict: 'PASS' },
      domainRecallDelta: -0.05,
      offDomainRecallDelta: 0
    })
    assert.equal(res.verdict, 'FAIL')
    assert.deepEqual(res.failedDimensions, ['domainRecallNonRegressing'])
    assert.match(res.blockingReasons[0], /-0\.05 < 0/)
  })

  it('fails when dimension 4 (offDomainRecallNonIncreasing / DET-07) increases (> 0)', () => {
    const res = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: VALID_SKILL_MD,
      securityResult: { verdict: 'PASS' },
      domainRecallDelta: 0.1,
      offDomainRecallDelta: 0.03
    })
    assert.equal(res.verdict, 'FAIL')
    assert.deepEqual(res.failedDimensions, ['offDomainRecallNonIncreasing'])
    assert.match(res.blockingReasons[0], /DET-07/)
  })

  it('fails when dimension 5 (withinSizeBudget) exceeds maxBytes', () => {
    const oversized = `${VALID_SKILL_MD}\n${'x'.repeat(2000)}\n`
    const res = evaluateSkillRegressionGate({
      skillName: 'sqlite-busy-recovery',
      candidateContent: oversized,
      securityResult: { verdict: 'PASS' },
      domainRecallDelta: 0.1,
      offDomainRecallDelta: 0,
      maxBytes: 512
    })
    assert.equal(res.verdict, 'FAIL')
    assert.deepEqual(res.failedDimensions, ['withinSizeBudget'])
    assert.match(res.blockingReasons[0], /exceeds maxBytes=512/)
  })
})

describe('Conductor v12.1 Live CLI Smoke Test (bin/sa-entropy)', () => {
  it('runs bin/sa-entropy --cwd <repoRoot> --json deterministically with evidence on every finding', () => {
    const run1 = spawnSync(SA_ENTROPY, ['--cwd', REPO_ROOT, '--json'], { encoding: 'utf8' })
    assert.equal(run1.status, 0, `sa-entropy failed: ${run1.stderr}`)

    const parsed = JSON.parse(run1.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(typeof parsed.score, 'number')
    assert.ok(parsed.score >= 0 && parsed.score <= 100, `score out of range: ${parsed.score}`)
    assert.ok(parsed.scannedFiles > 0)
    assert.ok(parsed.totalLines > 0)
    assert.ok(Array.isArray(parsed.findings))
    assert.ok(Array.isArray(parsed.topCleanupCandidates))

    for (const f of parsed.findings) {
      assert.equal(typeof f.kind, 'string')
      assert.ok(f.kind.length > 0)
      assert.equal(typeof f.severity, 'string')
      assert.ok(f.severity.length > 0)
      assert.equal(typeof f.file, 'string')
      assert.ok(f.file.length > 0)
      assert.equal(typeof f.line, 'number')
      assert.ok(f.line >= 1)
      assert.equal(typeof f.symbol, 'string')
      assert.ok(f.symbol.length > 0)
      assert.equal(typeof f.evidence, 'string')
      assert.ok(f.evidence.length > 0)
    }

    // Second run must be byte-identical
    const run2 = spawnSync(SA_ENTROPY, ['--cwd', REPO_ROOT, '--json'], { encoding: 'utf8' })
    assert.equal(run2.status, 0)
    assert.equal(run1.stdout, run2.stdout)

    // Human-readable output & help smoke check
    const human = spawnSync(SA_ENTROPY, ['--cwd', REPO_ROOT], { encoding: 'utf8' })
    assert.equal(human.status, 0)
    assert.match(human.stdout, /Repo Entropy Audit — Health Score:/)

    const help = spawnSync(SA_ENTROPY, ['--help'], { encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /Usage: sa-entropy/)
  })

  it('exits nonzero with fail-closed JSON/stderr report on nonexistent and 0-file directories', () => {
    const missingRoot = path.join(os.tmpdir(), `v121-cli-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const missJson = spawnSync(SA_ENTROPY, ['--cwd', missingRoot, '--json'], { encoding: 'utf8' })
    assert.notEqual(missJson.status, 0, 'expected nonzero exit for nonexistent cwd')
    const missParsed = JSON.parse(missJson.stdout)
    assert.equal(missParsed.ok, false)
    assert.equal(missParsed.status, 'invalid_target')
    assert.equal(missParsed.score, null)
    assert.equal(missParsed.grade, 'N/A')
    assert.equal(missParsed.scannedFiles, 0)

    const missHuman = spawnSync(SA_ENTROPY, ['--cwd', missingRoot], { encoding: 'utf8' })
    assert.notEqual(missHuman.status, 0, 'expected nonzero exit in human mode for nonexistent cwd')
    assert.match(missHuman.stderr, /FAILED \(invalid_target\)/)

    const emptyDir = makeFixtureRepo({ 'worker/notes.txt': 'empty\n' })
    try {
      const emptyJson = spawnSync(SA_ENTROPY, ['--cwd', emptyDir, '--dir', 'worker', '--json'], { encoding: 'utf8' })
      assert.notEqual(emptyJson.status, 0, 'expected nonzero exit for 0-file scan directory')
      const emptyParsed = JSON.parse(emptyJson.stdout)
      assert.equal(emptyParsed.ok, false)
      assert.equal(emptyParsed.status, 'insufficient_coverage')
      assert.equal(emptyParsed.score, null)
      assert.equal(emptyParsed.grade, 'N/A')
      assert.equal(emptyParsed.scannedFiles, 0)
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true })
    }
  })
})
