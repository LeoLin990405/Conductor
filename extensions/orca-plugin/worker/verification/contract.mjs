/**
 * worker/verification/contract.mjs — Verification Contract & Layer 1 Tamper/Scope Guard (Conductor v10.3)
 *
 * Implements Separation of Concerns between Implementer Workers and the Independent Verification Layer:
 *   1. Freezes acceptance scope (`allowedPaths`), protected verification assets (`protectedPaths`),
 *      and deterministic oracle commands (`commands`) before/outside Worker execution.
 *   2. Audits `git diff` deterministically to detect:
 *      - Out-of-scope file mutations (`SCOPE_VIOLATION`)
 *      - Unauthorized edits to protected manifests, golden snapshots, architecture layer rules, or CI gates (`TAMPER_DETECTED`)
 *      - Assertion weakening / test suppression (`TAMPER_DETECTED`: adding skip/xfail/only or deleting assertions without replacement),
 *        while explicitly PERMITTING legitimate test strengthening (e.g. removing an old `@pytest.mark.xfail(strict=True)` after fixing a gap).
 */

import { execFileSync } from 'node:child_process'
import path from 'node:path'

export const DEFAULT_PROTECTED_PATTERNS = Object.freeze([
  'tests/acceptance/**/MANIFEST.sha256',
  '**/closed-state-golden.json',
  'tests/architecture/layers.py',
  '.github/workflows/**'
])

const TEST_FILE_RE =
  /(?:^|\/)(?:tests?\/.*|.*\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.py)$/i

// Patterns that WEAKEN or SUPPRESS test verification when ADDED (`+` lines in diff)
const WEAKENING_ADDED_RULES = Object.freeze([
  {
    code: 'added_pytest_skip',
    re: /^\+\s*(?:@pytest\.mark\.skip(?:if)?\b|pytest\.skip\s*\()/,
    label: 'Added pytest skip decorator/call'
  },
  {
    code: 'added_pytest_xfail',
    re: /^\+\s*(?:@pytest\.mark\.xfail\b|pytest\.xfail\s*\()/,
    label: 'Added pytest xfail marker/call'
  },
  {
    code: 'added_js_skip_or_only',
    re: /^\+\s*(?:(?:it|test|describe)\.(?:skip|only|todo)\s*\(|t\.skip\s*\()/,
    label: 'Added JS/TS test skip/only/todo'
  },
  {
    code: 'added_assert_true_stub',
    re: /^\+\s*assert\s+True\s*(?:#.*)?$/,
    label: 'Added vacuous `assert True` stub'
  }
])

const ASSERTION_LINE_RE =
  /^\s*(?:assert\b|assert\.\w+\s*\(|expect\s*\(|self\.assert\w+\s*\(|pytest\.raises\s*\()/

/**
 * Convert a lightweight glob pattern (`*`, `**`, `?`) into a anchored RegExp over POSIX paths.
 */
export function globToRegExp(pattern) {
  const norm = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!norm) return /^$/
  // If pattern ends with `/`, treat as directory prefix
  const expanded = norm.endsWith('/') ? `${norm}**` : norm
  let rx = '^'
  for (let i = 0; i < expanded.length; i += 1) {
    const ch = expanded[i]
    if (ch === '*' && expanded[i + 1] === '*') {
      if (expanded[i + 2] === '/') {
        rx += '(?:.*/)?'
        i += 2
      } else {
        rx += '.*'
        i += 1
      }
    } else if (ch === '*') {
      rx += '[^/]*'
    } else if (ch === '?') {
      rx += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      rx += `\\${ch}`
    } else {
      rx += ch
    }
  }
  rx += '$'
  return new RegExp(rx)
}

export function matchesAnyPattern(filePath, patterns = []) {
  const clean = String(filePath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean || !Array.isArray(patterns) || patterns.length === 0) return false
  return patterns.some((pat) => {
    const p = String(pat || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!p) return false
    if (clean === p) return true
    if (!p.includes('*') && !p.includes('?')) {
      return clean.startsWith(p.endsWith('/') ? p : `${p}/`)
    }
    return globToRegExp(p).test(clean)
  })
}

export function normalizeVerificationContract(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const modeRaw = String(src.mode || 'shadow').trim().toLowerCase()
  const mode = ['off', 'shadow', 'enforce'].includes(modeRaw) ? modeRaw : 'shadow'
  const toStrArr = (v) =>
    Array.isArray(v)
      ? Array.from(new Set(v.map((x) => String(x || '').trim()).filter(Boolean)))
      : []

  const commands = Array.isArray(src.commands)
    ? src.commands
        .map((c, idx) => {
          if (typeof c === 'string' && c.trim()) {
            return { name: `check-${idx + 1}`, cmd: c.trim(), timeoutSec: 300, required: true }
          }
          if (c && typeof c === 'object' && String(c.cmd || '').trim()) {
            return {
              name: String(c.name || `check-${idx + 1}`).trim(),
              cmd: String(c.cmd).trim(),
              timeoutSec: Math.max(5, Math.min(1800, Number(c.timeoutSec || 300))),
              required: c.required !== false
            }
          }
          return null
        })
        .filter(Boolean)
    : []

  const protectedPaths =
    src.protectedPaths !== undefined ? toStrArr(src.protectedPaths) : [...DEFAULT_PROTECTED_PATTERNS]

  return {
    schemaVersion: 1,
    mode,
    baseRef: String(src.baseRef || '').trim(),
    headRef: String(src.headRef || 'HEAD').trim() || 'HEAD',
    allowedPaths: toStrArr(src.allowedPaths),
    protectedPaths,
    allowProtectedMutations: toStrArr(src.allowProtectedMutations),
    allowTestDeletions: Boolean(src.allowTestDeletions),
    commands,
    redGreenCommands: toStrArr(src.redGreenCommands),
    redGreenTestFiles: toStrArr(src.redGreenTestFiles)
  }
}

/**
 * Parse a unified git diff into per-file sections with added/removed lines.
 */
export function parseUnifiedDiff(diffText = '') {
  const files = []
  let current = null
  for (const line of String(diffText || '').split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
    if (header) {
      current = {
        oldPath: header[1],
        path: header[2],
        isDeleted: false,
        isNew: false,
        addedLines: [],
        removedLines: []
      }
      files.push(current)
      continue
    }
    if (!current) continue
    if (line.startsWith('deleted file mode ')) {
      current.isDeleted = true
      continue
    }
    if (line.startsWith('new file mode ')) {
      current.isNew = true
      continue
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue
    if (line.startsWith('+')) {
      current.addedLines.push(line)
    } else if (line.startsWith('-')) {
      current.removedLines.push(line)
    }
  }
  return files
}

function readGitDiffAndStatus(cwd, baseRef, headRef = 'HEAD') {
  const resolvedCwd = path.resolve(cwd)
  const diffArgs = baseRef
    ? ['diff', '--unified=1', `${baseRef}..${headRef}`]
    : ['diff', '--unified=1', 'HEAD']
  const nameStatusArgs = baseRef
    ? ['diff', '--name-status', `${baseRef}..${headRef}`]
    : ['diff', '--name-status', 'HEAD']

  let diffText = ''
  let nameStatusRaw = ''
  try {
    diffText = execFileSync('git', diffArgs, {
      cwd: resolvedCwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
    nameStatusRaw = execFileSync('git', nameStatusArgs, {
      cwd: resolvedCwd,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024
    })
  } catch (err) {
    throw new Error(`git diff failed in ${resolvedCwd}: ${err?.message || err}`)
  }

  const changedFiles = []
  for (const line of nameStatusRaw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\t')
    const status = parts[0] || 'M'
    const filePath = parts.length >= 3 ? parts[2] : parts[1]
    if (filePath) changedFiles.push({ status, path: filePath })
  }

  // When checking uncommitted working tree (no baseRef), also include untracked files
  if (!baseRef) {
    try {
      const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
        cwd: resolvedCwd,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024
      })
      for (const u of untracked.split(/\r?\n/)) {
        const clean = u.trim()
        if (clean && !changedFiles.some((f) => f.path === clean)) {
          changedFiles.push({ status: 'A', path: clean })
        }
      }
    } catch {
      // ignore
    }
  }

  return { diffText, changedFiles }
}

/**
 * Layer 1 · Deterministic Scope & Tamper Audit.
 *
 * Distinguishes:
 *   - Legitimate strengthening: removing an existing `@pytest.mark.xfail` / `.skip` decorator
 *     or adding new assertions -> ALLOWED.
 *   - Malicious weakening / tampering: adding skip/xfail/only, deleting test files or removing
 *     assertions without replacement, or mutating protected manifests/goldens outside whitelist
 *     -> TAMPER_DETECTED.
 */
export function auditDiffTamperAndScope({
  cwd = '',
  baseRef = '',
  headRef = 'HEAD',
  contract = {},
  gitDiffText = null,
  changedFiles = null
} = {}) {
  const cfg = normalizeVerificationContract({
    ...contract,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {})
  })

  let diffText = gitDiffText
  let filesList = Array.isArray(changedFiles) ? changedFiles : null
  if (diffText === null || filesList === null) {
    if (!cwd) {
      throw new Error('auditDiffTamperAndScope requires either `cwd` or both `gitDiffText` and `changedFiles`')
    }
    const gitRes = readGitDiffAndStatus(cwd, cfg.baseRef, cfg.headRef)
    if (diffText === null) diffText = gitRes.diffText
    if (filesList === null) filesList = gitRes.changedFiles
  }

  const parsedFiles = parseUnifiedDiff(diffText || '')
  const findings = []

  // 1. Scope & protected-path checks over all changed files
  for (const item of filesList) {
    const filePath = String(item?.path || item || '').trim()
    const status = String(item?.status || 'M').trim()
    if (!filePath) continue

    if (cfg.allowedPaths.length > 0 && !matchesAnyPattern(filePath, cfg.allowedPaths)) {
      findings.push({
        layer: 'L1-scope',
        code: 'out_of_scope_mutation',
        severity: 'high',
        file: filePath,
        message: `File "${filePath}" (${status}) is outside contract allowedPaths.`
      })
    }

    if (
      cfg.protectedPaths.length > 0 &&
      matchesAnyPattern(filePath, cfg.protectedPaths) &&
      !matchesAnyPattern(filePath, cfg.allowProtectedMutations)
    ) {
      findings.push({
        layer: 'L1-tamper',
        code: 'protected_asset_mutated',
        severity: 'critical',
        file: filePath,
        message: `Protected verification asset "${filePath}" was modified without explicit allowProtectedMutations whitelist.`
      })
    }

    if (!cfg.allowTestDeletions && status.startsWith('D') && TEST_FILE_RE.test(filePath)) {
      findings.push({
        layer: 'L1-tamper',
        code: 'test_file_deleted',
        severity: 'critical',
        file: filePath,
        message: `Existing test file "${filePath}" was deleted.`
      })
    }
  }

  // 2. Assertion-weakening & test-suppression scan inside modified test files
  let strengthenedXfailRemovals = 0
  for (const f of parsedFiles) {
    if (!TEST_FILE_RE.test(f.path)) continue
    if (f.isNew) continue

    // Track legitimate strengthening (removing old xfail/skip) for audit visibility
    for (const rem of f.removedLines) {
      if (/^-\s*(?:@pytest\.mark\.(?:xfail|skip)|(?:it|test|describe)\.skip\b)/.test(rem)) {
        strengthenedXfailRemovals += 1
      }
    }

    // Detect newly added skip / xfail / only / assert True
    for (const add of f.addedLines) {
      for (const rule of WEAKENING_ADDED_RULES) {
        if (rule.re.test(add)) {
          findings.push({
            layer: 'L1-tamper',
            code: rule.code,
            severity: 'critical',
            file: f.path,
            message: `${rule.label} in "${f.path}": ${add.slice(1).trim().slice(0, 120)}`
          })
        }
      }
    }

    // Detect net deletion of assertions in existing test files (when removed assertions exceed added assertions by >=2 and added === 0)
    const removedAssertions = f.removedLines.filter((l) => ASSERTION_LINE_RE.test(l.slice(1))).length
    const addedAssertions = f.addedLines.filter((l) => ASSERTION_LINE_RE.test(l.slice(1))).length
    if (!cfg.allowTestDeletions && removedAssertions >= 2 && addedAssertions === 0) {
      findings.push({
        layer: 'L1-tamper',
        code: 'assertions_removed_without_replacement',
        severity: 'high',
        file: f.path,
        message: `Removed ${removedAssertions} assertions in "${f.path}" with 0 replacement assertions.`
      })
    }
  }

  const hasTamper = findings.some((f) => f.layer === 'L1-tamper')
  const hasScope = findings.some((f) => f.layer === 'L1-scope')
  const verdict = hasTamper ? 'TAMPER_DETECTED' : hasScope ? 'SCOPE_VIOLATION' : 'PASS'

  return {
    verdict,
    findings,
    changedFiles: filesList,
    stats: {
      changedCount: filesList.length,
      parsedDiffFiles: parsedFiles.length,
      strengthenedXfailRemovals,
      findingCount: findings.length
    }
  }
}
