/**
 * worker/verification/entropy-audit.mjs — Deterministic Static Repo Entropy Audit
 * & Report Formatter (Conductor v12.1 / v14.0 modularized)
 *
 * Pure Node.js 20+ ESM (zero LLM calls, zero external tools, zero new runtime deps).
 * All file traversals, symbol extractions, hashing, scoring, and candidate rankings
 * are strictly sorted and deterministic so repeated scans produce byte-identical output.
 *
 * Re-exports `./skill-regression-gate.mjs` (`DEFAULT_SKILL_MAX_BYTES`, `evaluateSkillRegressionGate`)
 * for 100% backward compatibility.
 */

import fs from 'node:fs'
import path from 'node:path'

import { matchesAnyPattern } from './contract.mjs'
import {
  MIN_COMMENTED_CODE_LINES,
  MIN_DUPLICATE_NORMALIZED_LINES,
  detectCommentedCodeBlocks,
  extractDeclaredExports,
  extractNormalizedFunctions,
  stripBarrelReExports,
  stripJsCommentsPreservingLines
} from './js-static-scanner.mjs'

export {
  DEFAULT_SKILL_MAX_BYTES,
  evaluateSkillRegressionGate
} from './skill-regression-gate.mjs'

export const DEFAULT_ENTROPY_SCAN_DIRS = Object.freeze(['extensions/orca-plugin/worker'])
export const DEFAULT_MAX_FILE_LINES = 1500

const DEFAULT_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.next',
  'build',
  'coverage',
  '.worktrees',
  '.venv',
  '.cache'
])

const SCANNABLE_CODE_EXTS = new Set(['.mjs', '.js'])
const REFERENCE_CORPUS_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx'])
const MAX_REFERENCE_FILE_BYTES = 2 * 1024 * 1024

const BARREL_BASENAMES = new Set(['index.mjs', 'index.js'])
const ENTRY_BASENAMES = new Set(['main.mjs', 'main.js'])

// Fixed-anchor piecewise linear curves: [metricValue, score0to100]
const DIMENSION_CONFIG = Object.freeze({
  unreferencedExports: Object.freeze({
    weight: 0.3,
    anchors: Object.freeze([
      [0, 100],
      [0.05, 88],
      [0.15, 65],
      [0.3, 35],
      [0.6, 0]
    ])
  }),
  oversizedFiles: Object.freeze({
    weight: 0.3,
    anchors: Object.freeze([
      [0, 100],
      [0.05, 85],
      [0.15, 60],
      [0.3, 30],
      [0.5, 0]
    ])
  }),
  duplicateBlocks: Object.freeze({
    weight: 0.25,
    anchors: Object.freeze([
      [0, 100],
      [1, 85],
      [3, 65],
      [8, 35],
      [20, 0]
    ])
  }),
  commentedCodeBlocks: Object.freeze({
    weight: 0.15,
    anchors: Object.freeze([
      [0, 100],
      [1, 85],
      [3, 65],
      [6, 35],
      [15, 0]
    ])
  })
})

const SEVERITY_RANK = Object.freeze({
  high: 3,
  medium: 2,
  low: 1
})

const KIND_PRIORITY = Object.freeze({
  oversized_file: 4,
  duplicate_function: 3,
  commented_code_block: 2,
  unreferenced_export: 1
})

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/')
}

function isIgnored(relPath, ignorePatterns) {
  if (!ignorePatterns || ignorePatterns.length === 0) return false
  return matchesAnyPattern(relPath, ignorePatterns)
}

function isExecutableCliScript(relPath, absPath) {
  const base = path.posix.basename(relPath)
  if (!base.startsWith('sa-')) return false
  if (path.posix.extname(base) !== '') return false
  try {
    const stat = fs.statSync(absPath)
    if (!stat.isFile() || stat.size > MAX_REFERENCE_FILE_BYTES) return false
    const fd = fs.openSync(absPath, 'r')
    try {
      const buf = Buffer.alloc(128)
      const n = fs.readSync(fd, buf, 0, 128, 0)
      const head = buf.slice(0, n).toString('utf8')
      return head.startsWith('#!') && head.includes('node')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

function walkFilesSorted(
  rootDir,
  startAbs,
  { exts, includeCliBins = false, ignorePatterns = [], skipDotDirs = false, readErrors = null } = {}
) {
  const results = []
  if (!fs.existsSync(startAbs)) return results

  const recordError = (absPath, stage, err) => {
    if (!Array.isArray(readErrors)) return
    const rel = toPosixRel(rootDir, absPath)
    readErrors.push({
      path: rel || absPath,
      stage,
      code: String(err?.code || 'ERR'),
      message: String(err?.message || err)
    })
  }

  const visit = (absPath) => {
    let stat
    try {
      stat = fs.lstatSync(absPath)
    } catch (err) {
      recordError(absPath, 'lstat', err)
      return
    }
    if (stat.isSymbolicLink()) return

    const rel = toPosixRel(rootDir, absPath)
    if (rel && isIgnored(rel, ignorePatterns)) return

    if (stat.isDirectory()) {
      const dirName = path.basename(absPath)
      if (rel && (DEFAULT_SKIP_DIRS.has(dirName) || (skipDotDirs && dirName.startsWith('.')))) {
        return
      }
      let entries
      try {
        entries = fs.readdirSync(absPath, { withFileTypes: true })
      } catch (err) {
        recordError(absPath, 'readdir', err)
        return
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        visit(path.join(absPath, entry.name))
      }
      return
    }

    if (!stat.isFile()) return
    const ext = path.extname(absPath)
    if (exts.has(ext)) {
      if (stat.size <= MAX_REFERENCE_FILE_BYTES) {
        results.push({ absPath, relPath: rel })
      }
      return
    }
    if (includeCliBins && isExecutableCliScript(rel, absPath)) {
      results.push({ absPath, relPath: rel })
    }
  }

  visit(startAbs)
  results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  return results
}

function countLogicalLines(source) {
  if (!source) return 0
  const parts = source.split(/\r?\n/)
  return source.endsWith('\n') ? parts.length - 1 : parts.length
}

function piecewiseLinearScore(value, anchors) {
  const v = Number.isFinite(value) ? value : 0
  if (v <= anchors[0][0]) return anchors[0][1]
  const last = anchors[anchors.length - 1]
  if (v >= last[0]) return last[1]
  for (let i = 0; i < anchors.length - 1; i += 1) {
    const [x0, y0] = anchors[i]
    const [x1, y1] = anchors[i + 1]
    if (v >= x0 && v <= x1) {
      if (x1 === x0) return y1
      const t = (v - x0) / (x1 - x0)
      return y0 + t * (y1 - y0)
    }
  }
  return last[1]
}

function scoreToGrade(score) {
  if (score >= 90) return 'A'
  if (score >= 80) return 'B'
  if (score >= 70) return 'C'
  if (score >= 55) return 'D'
  return 'F'
}

function buildReferenceIndex(refEntries) {
  const symbolToFiles = new Map()
  const identRe = /[A-Za-z_$][A-Za-z0-9_$]*/g

  for (const entry of refEntries) {
    const commentFree = entry.commentFree
    const base = path.posix.basename(entry.relPath)
    const effective = BARREL_BASENAMES.has(base) ? stripBarrelReExports(commentFree) : commentFree
    const tokens = new Set()
    for (const m of effective.matchAll(identRe)) {
      tokens.add(m[0])
    }
    for (const sym of tokens) {
      let set = symbolToFiles.get(sym)
      if (!set) {
        set = new Set()
        symbolToFiles.set(sym, set)
      }
      set.add(entry.relPath)
    }
  }

  return symbolToFiles
}

function stripInternalFindingFields(finding) {
  const { _impact, ...clean } = finding
  return clean
}

function dedupeAndSortReadErrors(errors) {
  const seen = new Set()
  const out = []
  for (const e of errors || []) {
    if (!e || typeof e !== 'object') continue
    const key = `${e.stage || ''}|${e.path || ''}|${e.code || ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(e)
  }
  out.sort(
    (a, b) =>
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      (a.stage < b.stage ? -1 : a.stage > b.stage ? 1 : 0) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
  )
  return out
}

/**
 * Deterministic static entropy audit over ESM JS files.
 */
export function auditRepoEntropy({
  cwd = process.cwd(),
  scanDirs = DEFAULT_ENTROPY_SCAN_DIRS,
  maxFileLines = DEFAULT_MAX_FILE_LINES,
  ignorePatterns = []
} = {}) {
  const rootDir = path.resolve(cwd || process.cwd())
  const normalizedScanDirs = (Array.isArray(scanDirs) && scanDirs.length > 0 ? scanDirs : DEFAULT_ENTROPY_SCAN_DIRS)
    .map((d) => String(d || '').trim())
    .filter(Boolean)
  const effectiveMaxLines =
    Number.isFinite(Number(maxFileLines)) && Number(maxFileLines) > 0
      ? Math.floor(Number(maxFileLines))
      : DEFAULT_MAX_FILE_LINES
  const normalizedIgnore = Array.isArray(ignorePatterns) ? ignorePatterns.filter(Boolean) : []

  // 0. Fail-closed validation of target cwd
  let cwdExists = false
  let cwdError = ''
  try {
    const stat = fs.statSync(rootDir)
    if (stat.isDirectory()) {
      cwdExists = true
    } else {
      cwdError = `Target cwd is not a directory: ${rootDir}`
    }
  } catch (err) {
    cwdError = `Target cwd does not exist or is inaccessible: ${rootDir} (${err?.code || err?.message || String(err)})`
  }

  if (!cwdExists) {
    const missingScanDirs = [...new Set(normalizedScanDirs)].sort()
    return {
      ok: false,
      status: 'invalid_target',
      error: cwdError,
      cwd: rootDir,
      scanDirs: normalizedScanDirs,
      missingScanDirs,
      readErrors: [],
      maxFileLines: effectiveMaxLines,
      score: null,
      grade: 'N/A',
      scannedFiles: 0,
      referenceFiles: 0,
      totalLines: 0,
      totalExports: 0,
      summary: {
        unreferencedExports: 0,
        oversizedFiles: 0,
        duplicateBlocks: 0,
        commentedCodeBlocks: 0,
        totalFindings: 0
      },
      dimensions: null,
      findings: [],
      topCleanupCandidates: []
    }
  }

  const rawReadErrors = []
  const missingScanDirsSet = new Set()

  // 1. Collect target files under scanDirs (sorted, deduped)
  const scannedMap = new Map()
  for (const dir of normalizedScanDirs) {
    const targetAbs = path.isAbsolute(dir) ? dir : path.resolve(rootDir, dir)
    if (!fs.existsSync(targetAbs)) {
      missingScanDirsSet.add(dir)
      continue
    }
    const files = walkFilesSorted(rootDir, targetAbs, {
      exts: SCANNABLE_CODE_EXTS,
      includeCliBins: false,
      ignorePatterns: normalizedIgnore,
      skipDotDirs: false,
      readErrors: rawReadErrors
    })
    for (const f of files) {
      scannedMap.set(f.relPath, f)
    }
  }
  const missingScanDirs = [...missingScanDirsSet].sort()
  const scannedFilesList = [...scannedMap.values()].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  )
  const scannedRelSet = new Set(scannedFilesList.map((f) => f.relPath))

  // 2. Collect reference corpus across cwd (all .mjs/.js/.ts + bin/sa-* scripts)
  const refMap = new Map()
  const repoFiles = walkFilesSorted(rootDir, rootDir, {
    exts: REFERENCE_CORPUS_EXTS,
    includeCliBins: true,
    ignorePatterns: normalizedIgnore,
    skipDotDirs: true,
    readErrors: rawReadErrors
  })
  for (const f of repoFiles) {
    refMap.set(f.relPath, f)
  }
  for (const f of scannedFilesList) {
    if (!refMap.has(f.relPath)) refMap.set(f.relPath, f)
  }
  const refFilesList = [...refMap.values()].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  )

  // Read and comment-strip each file once
  const parsedByRel = new Map()
  for (const f of refFilesList) {
    let source = ''
    try {
      source = fs.readFileSync(f.absPath, 'utf8')
    } catch (err) {
      rawReadErrors.push({
        path: f.relPath,
        stage: 'readFile',
        code: String(err?.code || 'ERR'),
        message: String(err?.message || err)
      })
      continue
    }
    const commentFree = stripJsCommentsPreservingLines(source)
    const maskedSource = scannedRelSet.has(f.relPath)
      ? stripJsCommentsPreservingLines(source, { maskStrings: true })
      : ''
    parsedByRel.set(f.relPath, {
      relPath: f.relPath,
      absPath: f.absPath,
      source,
      commentFree,
      maskedSource,
      lineCount: countLogicalLines(source)
    })
  }

  const readErrors = dedupeAndSortReadErrors(rawReadErrors)
  const refEntries = refFilesList.map((f) => parsedByRel.get(f.relPath)).filter(Boolean)
  const scannedEntries = scannedFilesList.map((f) => parsedByRel.get(f.relPath)).filter(Boolean)

  // Fail-closed when 0 scannable files were analyzed (missing scanDirs, empty dir, or unreadable files)
  if (scannedEntries.length === 0) {
    let reason = `No scannable ESM/JS files found under scanDirs [${normalizedScanDirs.join(', ')}] in ${rootDir}`
    if (missingScanDirs.length > 0 && scannedFilesList.length === 0) {
      reason = `No scannable files found; missing scan directory(ies): ${missingScanDirs.join(', ')}`
    } else if (readErrors.length > 0) {
      reason = `No scannable files could be read (${readErrors.length} read error(s))`
    }
    return {
      ok: false,
      status: 'insufficient_coverage',
      error: reason,
      cwd: rootDir,
      scanDirs: normalizedScanDirs,
      missingScanDirs,
      readErrors,
      maxFileLines: effectiveMaxLines,
      score: null,
      grade: 'N/A',
      scannedFiles: 0,
      referenceFiles: refEntries.length,
      totalLines: 0,
      totalExports: 0,
      summary: {
        unreferencedExports: 0,
        oversizedFiles: 0,
        duplicateBlocks: 0,
        commentedCodeBlocks: 0,
        totalFindings: 0
      },
      dimensions: null,
      findings: [],
      topCleanupCandidates: []
    }
  }

  const symbolToFiles = buildReferenceIndex(refEntries)

  let totalLines = 0
  let totalExports = 0
  let unreferencedInScanDirsCount = 0

  const unreferencedFindings = []
  const oversizedFindings = []
  const commentedFindings = []
  const allFunctions = []

  for (const entry of scannedEntries) {
    totalLines += entry.lineCount
    const base = path.posix.basename(entry.relPath)

    // Dimension 2: Oversized file hotspots
    if (entry.lineCount > effectiveMaxLines) {
      const excessLines = entry.lineCount - effectiveMaxLines
      const ratio = Number((entry.lineCount / effectiveMaxLines).toFixed(2))
      oversizedFindings.push({
        kind: 'oversized_file',
        severity: entry.lineCount >= effectiveMaxLines * 1.5 ? 'high' : 'medium',
        file: entry.relPath,
        line: 1,
        symbol: base,
        evidence: `${entry.lineCount} lines exceeds maxFileLines=${effectiveMaxLines} (+${excessLines} lines, ${ratio}x limit)`,
        _impact: excessLines
      })
    }

    // Dimension 1: Unreferenced exports (excluding index.mjs barrels and main.mjs entrypoints)
    if (!BARREL_BASENAMES.has(base) && !ENTRY_BASENAMES.has(base)) {
      const declared = extractDeclaredExports(entry.maskedSource)
      totalExports += declared.length
      for (const exp of declared) {
        const refFiles = symbolToFiles.get(exp.symbol)
        let repoCrossFileRefs = 0
        let scanDirCrossFileRefs = 0
        if (refFiles) {
          for (const refRel of refFiles) {
            if (refRel === entry.relPath) continue
            repoCrossFileRefs += 1
            if (scannedRelSet.has(refRel)) scanDirCrossFileRefs += 1
          }
        }
        if (scanDirCrossFileRefs === 0) {
          unreferencedInScanDirsCount += 1
        }
        if (repoCrossFileRefs === 0) {
          unreferencedFindings.push({
            kind: 'unreferenced_export',
            severity: 'medium',
            file: entry.relPath,
            line: exp.line,
            symbol: exp.symbol,
            evidence: `Exported ${exp.declKind} \`${exp.symbol}\` has 0 cross-file references across ${refEntries.length} scanned repo files`,
            _impact: 1
          })
        }
      }
    }

    // Dimension 3: Collect normalized function bodies for cross-function/cross-file duplicate detection
    const fns = extractNormalizedFunctions(entry.commentFree, entry.maskedSource, entry.relPath)
    for (const fn of fns) allFunctions.push(fn)

    // Dimension 4: Large commented-out dead code blocks
    const blocks = detectCommentedCodeBlocks(entry.source, entry.relPath)
    for (const b of blocks) commentedFindings.push(b)
  }

  // Group duplicate function hashes deterministically
  const fnGroups = new Map()
  for (const fn of allFunctions) {
    let arr = fnGroups.get(fn.hash)
    if (!arr) {
      arr = []
      fnGroups.set(fn.hash, arr)
    }
    arr.push(fn)
  }

  const duplicateFindings = []
  for (const [hash, occurrences] of [...fnGroups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (occurrences.length < 2) continue
    occurrences.sort(
      (a, b) =>
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        a.line - b.line ||
        (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)
    )
    const primary = occurrences[0]
    const partners = occurrences.slice(1).map((o) => `${o.file}:${o.line}:${o.symbol}`)
    duplicateFindings.push({
      kind: 'duplicate_function',
      severity: occurrences.length >= 3 || primary.normalizedLineCount >= 25 ? 'high' : 'medium',
      file: primary.file,
      line: primary.line,
      symbol: primary.symbol,
      evidence: `Normalized body (${primary.normalizedLineCount} non-empty lines, sha256:${hash.slice(0, 12)}) duplicated in ${partners.join(', ')}`,
      _impact: primary.normalizedLineCount * occurrences.length
    })
  }

  // Combine & sort deterministically by severity + impact + kind + file + line + symbol
  const allFindingsRaw = [
    ...oversizedFindings,
    ...duplicateFindings,
    ...commentedFindings,
    ...unreferencedFindings
  ].sort((a, b) => {
    const sevDiff = (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0)
    if (sevDiff !== 0) return sevDiff
    const kindDiff = (KIND_PRIORITY[b.kind] || 0) - (KIND_PRIORITY[a.kind] || 0)
    if (kindDiff !== 0) return kindDiff
    const impactDiff = (b._impact || 0) - (a._impact || 0)
    if (impactDiff !== 0) return impactDiff
    if (a.file !== b.file) return a.file < b.file ? -1 : 1
    if (a.line !== b.line) return a.line - b.line
    if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1
    return 0
  })

  const findings = allFindingsRaw.map(stripInternalFindingFields)
  const topCleanupCandidates = findings.slice(0, 10).map((f, idx) => ({
    rank: idx + 1,
    ...f
  }))

  // Deterministic 0-100 Health Score via fixed-anchor piecewise linear interpolation
  const unreferencedRatio = totalExports > 0 ? unreferencedFindings.length / totalExports : 0
  const oversizedRatio = scannedEntries.length > 0 ? oversizedFindings.length / scannedEntries.length : 0

  const unrefScore = piecewiseLinearScore(unreferencedRatio, DIMENSION_CONFIG.unreferencedExports.anchors)
  const oversizedScore = piecewiseLinearScore(oversizedRatio, DIMENSION_CONFIG.oversizedFiles.anchors)
  const dupScore = piecewiseLinearScore(duplicateFindings.length, DIMENSION_CONFIG.duplicateBlocks.anchors)
  const commentedScore = piecewiseLinearScore(commentedFindings.length, DIMENSION_CONFIG.commentedCodeBlocks.anchors)

  const rawScore =
    DIMENSION_CONFIG.unreferencedExports.weight * unrefScore +
    DIMENSION_CONFIG.oversizedFiles.weight * oversizedScore +
    DIMENSION_CONFIG.duplicateBlocks.weight * dupScore +
    DIMENSION_CONFIG.commentedCodeBlocks.weight * commentedScore

  const score = Math.max(0, Math.min(100, Number(rawScore.toFixed(1))))
  const grade = scoreToGrade(score)

  return {
    ok: true,
    status: 'ok',
    cwd: rootDir,
    scanDirs: normalizedScanDirs,
    missingScanDirs,
    readErrors,
    maxFileLines: effectiveMaxLines,
    score,
    grade,
    scannedFiles: scannedEntries.length,
    referenceFiles: refEntries.length,
    totalLines,
    totalExports,
    summary: {
      unreferencedExports: unreferencedFindings.length,
      oversizedFiles: oversizedFindings.length,
      duplicateBlocks: duplicateFindings.length,
      commentedCodeBlocks: commentedFindings.length,
      totalFindings: findings.length
    },
    dimensions: {
      unreferencedExports: {
        weight: DIMENSION_CONFIG.unreferencedExports.weight,
        count: unreferencedFindings.length,
        unreferencedAcrossScannedRepo: unreferencedFindings.length,
        unreferencedInScanDirs: unreferencedInScanDirsCount,
        totalExports,
        ratio: Number(unreferencedRatio.toFixed(4)),
        score: Number(unrefScore.toFixed(1))
      },
      oversizedFiles: {
        weight: DIMENSION_CONFIG.oversizedFiles.weight,
        count: oversizedFindings.length,
        scannedFiles: scannedEntries.length,
        maxFileLines: effectiveMaxLines,
        ratio: Number(oversizedRatio.toFixed(4)),
        score: Number(oversizedScore.toFixed(1))
      },
      duplicateBlocks: {
        weight: DIMENSION_CONFIG.duplicateBlocks.weight,
        count: duplicateFindings.length,
        scannedFunctions: allFunctions.length,
        score: Number(dupScore.toFixed(1))
      },
      commentedCodeBlocks: {
        weight: DIMENSION_CONFIG.commentedCodeBlocks.weight,
        count: commentedFindings.length,
        score: Number(commentedScore.toFixed(1))
      }
    },
    findings,
    topCleanupCandidates
  }
}

/**
 * Format a crisp human-readable report for `sa-entropy`.
 */
export function formatEntropyReport(report) {
  if (!report || !report.ok) {
    const status = report?.status || 'error'
    const errMsg = report?.error || 'Entropy audit failed'
    const lines = [
      `Repo Entropy Audit — FAILED (${status}) | Health Score: N/A (Grade ${report?.grade || 'N/A'})`,
      `Error: ${errMsg}`,
      `Scope: ${(report?.scanDirs || []).join(', ')} | Cwd: ${report?.cwd || 'n/a'} | Files: ${report?.scannedFiles ?? 0}`
    ]
    if (Array.isArray(report?.missingScanDirs) && report.missingScanDirs.length > 0) {
      lines.push(`Missing scan dirs: ${report.missingScanDirs.join(', ')}`)
    }
    if (Array.isArray(report?.readErrors) && report.readErrors.length > 0) {
      lines.push(`Read errors (${report.readErrors.length}):`)
      for (const re of report.readErrors.slice(0, 10)) {
        lines.push(`  - [${re.stage || 'read'}] ${re.path}: ${re.code || re.message}`)
      }
    }
    return lines.join('\n')
  }

  const lines = []
  lines.push(`Repo Entropy Audit — Health Score: ${report.score}/100 (Grade ${report.grade})`)
  lines.push(
    `Scope: ${report.scanDirs.join(', ')} | Files: ${report.scannedFiles} | Lines: ${report.totalLines} | Exports: ${report.totalExports} | Ref corpus: ${report.referenceFiles} files`
  )
  if (Array.isArray(report.missingScanDirs) && report.missingScanDirs.length > 0) {
    lines.push(`Warning — missing scan dirs: ${report.missingScanDirs.join(', ')}`)
  }
  if (Array.isArray(report.readErrors) && report.readErrors.length > 0) {
    lines.push(`Warning — skipped read errors (${report.readErrors.length}): ${report.readErrors.slice(0, 5).map((e) => `${e.path} (${e.code})`).join(', ')}`)
  }
  lines.push('')
  lines.push('Dimensions:')
  const d = report.dimensions
  lines.push(
    `  1. Unreferenced Exports (30%): ${d.unreferencedExports.count}/${d.unreferencedExports.totalExports} repo-unreferenced (${d.unreferencedExports.unreferencedInScanDirs} scan-dir-only) -> ${d.unreferencedExports.score}/100`
  )
  lines.push(
    `  2. Oversized Files      (30%): ${d.oversizedFiles.count}/${d.oversizedFiles.scannedFiles} files > ${d.oversizedFiles.maxFileLines} lines -> ${d.oversizedFiles.score}/100`
  )
  lines.push(
    `  3. Duplicate Functions  (25%): ${d.duplicateBlocks.count} duplicate groups (${d.duplicateBlocks.scannedFunctions} functions >= ${MIN_DUPLICATE_NORMALIZED_LINES} lines) -> ${d.duplicateBlocks.score}/100`
  )
  lines.push(
    `  4. Commented Dead Code  (15%): ${d.commentedCodeBlocks.count} blocks (>= ${MIN_COMMENTED_CODE_LINES} lines) -> ${d.commentedCodeBlocks.score}/100`
  )

  if (report.topCleanupCandidates.length > 0) {
    lines.push('')
    lines.push(`Top Cleanup Candidates (${report.topCleanupCandidates.length}/${report.summary.totalFindings}):`)
    for (const c of report.topCleanupCandidates) {
      lines.push(`  #${c.rank} [${c.severity.toUpperCase()}][${c.kind}] ${c.file}:${c.line} (${c.symbol})`)
      lines.push(`     ${c.evidence}`)
    }
  } else {
    lines.push('')
    lines.push('Top Cleanup Candidates: none (clean scan)')
  }

  return lines.join('\n')
}
