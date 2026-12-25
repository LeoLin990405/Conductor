/**
 * worker/verification/skill-regression-gate.mjs — Cold-Storage Skill Hub 5-Dimension Regression Gate
 *
 * Pure Node.js 20+ ESM leaf module (zero local deps, zero runtime npm deps).
 * Evaluates candidate cold-storage `SKILL.md` edits across 5 mandatory AND dimensions:
 *   1. formatValid
 *   2. securitySafe (fail-closed)
 *   3. domainRecallNonRegressing
 *   4. offDomainRecallNonIncreasing (DET-07 guard)
 *   5. withinSizeBudget
 */

export const DEFAULT_SKILL_MAX_BYTES = 24000

/**
 * Parse minimal YAML frontmatter (`--- ... ---`) for cold-storage SKILL.md validation.
 * Supports quoted/unquoted single-line values and indented block scalars (`|`, `>`).
 */
function parseSkillFrontmatter(content) {
  if (typeof content !== 'string') {
    return { valid: false, reason: 'candidateContent is not a string', fields: {}, body: '' }
  }
  const match = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/)
  if (!match) {
    return { valid: false, reason: 'missing or malformed YAML frontmatter (expected --- ... ---)', fields: {}, body: '' }
  }

  const yamlBlock = match[1]
  const body = match[2] || ''
  const fields = {}
  const lines = yamlBlock.split(/\r?\n/)

  let currentKey = ''
  let blockLines = null

  const flushBlock = () => {
    if (currentKey && blockLines !== null) {
      fields[currentKey] = blockLines.join('\n').trim()
    }
    currentKey = ''
    blockLines = null
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      if (blockLines !== null) blockLines.push('')
      continue
    }
    if (blockLines !== null && /^[ \t]+/.test(rawLine)) {
      blockLines.push(trimmed)
      continue
    }
    flushBlock()

    const kv = rawLine.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
    if (!kv) {
      return { valid: false, reason: `invalid YAML frontmatter line: "${trimmed.slice(0, 60)}"`, fields, body }
    }
    const key = kv[1]
    const rawVal = kv[2].trim()
    if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
      currentKey = key
      blockLines = []
      continue
    }
    let val = rawVal
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith('\'') && val.endsWith('\''))) {
      if (val.length >= 2) val = val.slice(1, -1).trim()
    }
    fields[key] = val
  }
  flushBlock()

  const name = String(fields.name || '').trim()
  const description = String(fields.description || '').trim()
  if (!name) {
    return { valid: false, reason: 'YAML frontmatter missing non-empty `name`', fields, body }
  }
  if (!description) {
    return { valid: false, reason: 'YAML frontmatter missing non-empty `description`', fields, body }
  }
  if (!body.trim()) {
    return { valid: false, reason: 'SKILL markdown body is empty', fields, body }
  }

  return { valid: true, reason: 'ok', fields, name, description, body }
}

/**
 * Pure 5-dimension AND regression gate for cold-storage Skill Hub iterations.
 * ALL 5 dimensions must pass -> `verdict: 'PASS'`; ANY single failure -> `verdict: 'FAIL'`.
 */
export function evaluateSkillRegressionGate({
  skillName = '',
  candidateContent = '',
  securityResult = null,
  domainRecallDelta = 0,
  offDomainRecallDelta = 0,
  maxBytes = DEFAULT_SKILL_MAX_BYTES
} = {}) {
  // 1. formatValid
  const fm = parseSkillFrontmatter(candidateContent)
  const formatDim = {
    passed: fm.valid,
    reason: fm.valid ? 'valid YAML frontmatter (name + description) and non-empty body' : fm.reason,
    name: fm.name || '',
    description: fm.description || '',
    bodyLength: fm.body ? fm.body.trim().length : 0
  }

  // 2. securitySafe (fail-closed: requires explicit PASS or WARN verdict, rejects BLOCK or missing)
  let securityPassed = false
  let securityReason = ''
  let securityVerdict = ''
  if (!securityResult || typeof securityResult !== 'object') {
    securityReason = 'missing securityResult (fail-closed: explicit PASS or WARN verdict required)'
  } else {
    securityVerdict = String(securityResult.verdict || '').trim().toUpperCase()
    if (securityVerdict === 'PASS' || securityVerdict === 'WARN') {
      securityPassed = true
      securityReason = `security verdict ${securityVerdict} permitted`
    } else if (securityVerdict === 'BLOCK') {
      const detail =
        (typeof securityResult.reason === 'string' && securityResult.reason.trim()) ||
        (Array.isArray(securityResult.findings) && securityResult.findings.length > 0
          ? `${securityResult.findings.length} blocking finding(s)`
          : '')
      securityReason = `securityResult verdict is BLOCK${detail ? ` (${detail})` : ''}`
    } else {
      securityReason = `unapproved securityResult verdict "${securityVerdict || 'empty'}" (expected PASS or WARN)`
    }
  }
  const securityDim = {
    passed: securityPassed,
    reason: securityReason,
    verdict: securityVerdict || null
  }

  // 3. domainRecallNonRegressing
  const dDelta = Number(domainRecallDelta)
  const domainPassed = Number.isFinite(dDelta) && dDelta >= 0
  const domainDim = {
    passed: domainPassed,
    reason: !Number.isFinite(dDelta)
      ? 'domainRecallDelta is not a finite number'
      : domainPassed
        ? `domainRecallDelta ${dDelta} >= 0`
        : `domainRecallDelta ${dDelta} < 0 (in-domain recall regressed)`,
    delta: dDelta
  }

  // 4. offDomainRecallNonIncreasing (DET-07 guard)
  const offDelta = Number(offDomainRecallDelta)
  const offDomainPassed = Number.isFinite(offDelta) && offDelta <= 0
  const offDomainDim = {
    passed: offDomainPassed,
    reason: !Number.isFinite(offDelta)
      ? 'offDomainRecallDelta is not a finite number'
      : offDomainPassed
        ? `offDomainRecallDelta ${offDelta} <= 0 (DET-07 satisfied)`
        : `DET-07 violation: offDomainRecallDelta ${offDelta} > 0 (off-domain recall bleed increased)`,
    delta: offDelta,
    guard: 'DET-07'
  }

  // 5. withinSizeBudget
  const contentStr = typeof candidateContent === 'string' ? candidateContent : ''
  const bytes = Buffer.byteLength(contentStr, 'utf8')
  const budget = Number(maxBytes)
  const budgetValid = Number.isFinite(budget) && budget > 0
  const sizePassed = budgetValid && bytes <= budget
  const sizeDim = {
    passed: sizePassed,
    reason: !budgetValid
      ? `invalid maxBytes=${maxBytes}`
      : sizePassed
        ? `${bytes} bytes <= maxBytes=${budget}`
        : `candidate size ${bytes} bytes exceeds maxBytes=${budget}`,
    bytes,
    maxBytes: budget
  }

  const dimensions = {
    formatValid: formatDim,
    securitySafe: securityDim,
    domainRecallNonRegressing: domainDim,
    offDomainRecallNonIncreasing: offDomainDim,
    withinSizeBudget: sizeDim
  }

  const passedDimensions = []
  const failedDimensions = []
  const blockingReasons = []

  for (const [key, dim] of Object.entries(dimensions)) {
    if (dim.passed) {
      passedDimensions.push(key)
    } else {
      failedDimensions.push(key)
      blockingReasons.push(`${key}: ${dim.reason}`)
    }
  }

  const allPassed = failedDimensions.length === 0

  return {
    ok: allPassed,
    verdict: allPassed ? 'PASS' : 'FAIL',
    skillName: String(skillName || fm.name || ''),
    passedDimensions,
    failedDimensions,
    blockingReasons,
    dimensions
  }
}
