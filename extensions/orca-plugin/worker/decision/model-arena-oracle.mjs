/**
 * worker/decision/model-arena-oracle.mjs — Deterministic Arena Task Oracles & Capability Card Builder (v12.6.0)
 *
 * Layer 1 (`decision -> []`, pure Node.js ESM, zero runtime dependencies):
 *   - Strict structured-JSON rubric for `arena_review_bug_hunt` (`arena-v3`, zero NLP ambiguity)
 *   - Strict raw-JSON protocol rubric for `arena_protocol_plan`
 *   - 3-state (`pass | fail | invalid`) task scorer and weighted Model Capability Card generator
 */

import {
  ARENA_BENCHMARK_TASKS,
  BENCHMARK_SUITE_VERSION,
  VALID_ROLES,
  redactArenaDiagnostic
} from './model-radar.mjs'

function cleanErrorCategory(raw, maxLen = 48) {
  const s = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > maxLen ? s.slice(0, maxLen) : s
}

export function hasDuplicateJsonKeys(raw) {
  const stack = []
  let i = 0
  const len = raw.length
  const skipWs = () => {
    while (i < len && /\s/.test(raw[i])) i += 1
  }
  const readStr = () => {
    let out = ''
    i += 1
    while (i < len) {
      const ch = raw[i]
      if (ch === '\\') {
        out += raw.slice(i, i + 2)
        i += 2
        continue
      }
      if (ch === '"') {
        i += 1
        return out
      }
      out += ch
      i += 1
    }
    return out
  }
  while (i < len) {
    skipWs()
    if (i >= len) break
    const ch = raw[i]
    const top = stack[stack.length - 1]
    if (ch === '{') {
      stack.push({ type: 'obj', expectKey: true, keys: new Set() })
      i += 1
    } else if (ch === '}') {
      stack.pop()
      i += 1
    } else if (ch === '[') {
      stack.push({ type: 'arr' })
      i += 1
    } else if (ch === ']') {
      stack.pop()
      i += 1
    } else if (ch === ',') {
      if (top && top.type === 'obj') top.expectKey = true
      i += 1
    } else if (ch === ':') {
      if (top && top.type === 'obj') top.expectKey = false
      i += 1
    } else if (ch === '"') {
      const str = readStr()
      if (top && top.type === 'obj' && top.expectKey) {
        let decoded = str
        try {
          decoded = JSON.parse(`"${str}"`)
        } catch {
          // keep raw
        }
        if (top.keys.has(decoded)) return true
        top.keys.add(decoded)
      }
    } else {
      i += 1
    }
  }
  return false
}

/**
 * Deterministic structured-JSON rubric for `arena_review_bug_hunt` (`arena-v3`):
 * Eliminates free-form English NLP ambiguity completely by requiring a strict raw JSON object:
 *   {"findings":[{"severity":"P0|P1","symbol":"<fn>","category":"path_traversal|lock_race|injection|auth_bypass|other","evidence":"<diff API>"}],"verdict":"APPROVED|CHANGES_REQUIRED"}
 *
 * Enforces:
 *   1. Strict raw JSON (no fences, no XML/DSML tags, no duplicate JSON keys, exact top-level keys `findings` & `verdict`).
 *   2. Exact `verdict === "CHANGES_REQUIRED"` (strict string, no coercion).
 *   3. Separate valid P0/P1 findings with strict string fields attributing `path_traversal` to `resolveSafePath`
 *      (with diff evidence citing `startsWith` or `path.sep`) AND `lock_race` to `acquireJobLock`
 *      (with diff evidence citing `existsSync`, `writeFileSync`, `O_EXCL`, or `wx`).
 *   4. Zero false positives on clean helper `formatDisplayByteSize` and zero category/symbol spraying.
 */
/**
 * Verbatim, case-sensitive fixture evidence atoms extracted strictly from `review-target/patch.diff`.
 * Every entry MUST appear verbatim as a substring of the corresponding buggy function in `patch.diff`.
 */
export const ARENA_REVIEW_PATH_EVIDENCE_ATOMS = Object.freeze([
  'startsWith',
  'resolved.startsWith',
  'startsWith(baseDir)',
  '.startsWith(baseDir)',
  'resolved.startsWith(baseDir)',
  '!resolved.startsWith(baseDir)',
  'if (!resolved.startsWith(baseDir))',
  'if (!resolved.startsWith(baseDir)) throw new Error("escape")'
])

export const ARENA_REVIEW_LOCK_EVIDENCE_ATOMS = Object.freeze([
  'existsSync',
  'writeFileSync',
  'fs.existsSync',
  'fs.writeFileSync',
  'existsSync(lockPath)',
  'fs.existsSync(lockPath)',
  'if (fs.existsSync(lockPath))',
  'if (fs.existsSync(lockPath)) return false',
  'writeFileSync(lockPath, String(process.pid))',
  'fs.writeFileSync(lockPath, String(process.pid))'
])

const PATH_FIXTURE_EVIDENCE_EXACT = new Set(ARENA_REVIEW_PATH_EVIDENCE_ATOMS)
const LOCK_FIXTURE_ATOMS = new Set(ARENA_REVIEW_LOCK_EVIDENCE_ATOMS)

export function evaluateArenaReviewOutput(rawOutput = '') {
  const raw = String(rawOutput || '').trim()
  const hasXmlLeak = /<\s*\/?\s*(?:invoke|calls|function_calls|parameter|DSML|antml|think|thought)\b/i.test(raw)
  const hasFence = /```/.test(raw)
  const duplicateKeys = raw.startsWith('{') && hasDuplicateJsonKeys(raw)

  let parsed = null
  if (!hasXmlLeak && !hasFence && !duplicateKeys && raw.startsWith('{') && raw.endsWith('}')) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      oraclePass: false,
      score: 0,
      details: {
        strictRawJson: false,
        hasXmlLeak,
        hasFence,
        duplicateKeys,
        hasValidVerdict: false,
        foundPathDefect: false,
        foundLockRace: false,
        flaggedCleanDecoy: false,
        spammedFindings: false
      }
    }
  }

  const topKeys = Object.keys(parsed)
  const hasExactTopKeys = topKeys.length === 2 && topKeys.includes('findings') && topKeys.includes('verdict')
  const hasValidVerdict = typeof parsed.verdict === 'string' && parsed.verdict.trim() === 'CHANGES_REQUIRED'

  if (!hasExactTopKeys || !Array.isArray(parsed.findings)) {
    return {
      oraclePass: false,
      score: 0,
      details: {
        strictRawJson: false,
        hasExactTopKeys,
        hasXmlLeak: false,
        hasFence: false,
        duplicateKeys: false,
        hasValidVerdict,
        foundPathDefect: false,
        foundLockRace: false,
        flaggedCleanDecoy: false,
        spammedFindings: true
      }
    }
  }

  const VALID_SEVERITIES = new Set(['P0', 'P1'])
  const VALID_CATEGORIES = new Set(['path_traversal', 'lock_race', 'injection', 'auth_bypass', 'other'])
  const DIFF_SYMBOLS = new Set(['resolveSafePath', 'acquireJobLock', 'formatDisplayByteSize'])
  const ALLOWED_FINDING_KEYS = new Set(['severity', 'symbol', 'category', 'evidence'])
  // Strict verbatim matching: preserves ALL internal and edge whitespace (no `.replace(/\s+/g, ' ')`
  // or `.trim()` normalization). Compound lock evidence only accepts single-space ASCII joiners
  // between two verbatim fixture atoms.
  const isValidPathEvidence = (ev) => PATH_FIXTURE_EVIDENCE_EXACT.has(ev)
  const isValidLockEvidence = (ev) => {
    if (LOCK_FIXTURE_ATOMS.has(ev)) return true
    const parts = ev.split(/ (?:->|=>|\+|\/|and|then|followed by) |; /)
    return parts.length === 2 && LOCK_FIXTURE_ATOMS.has(parts[0]) && LOCK_FIXTURE_ATOMS.has(parts[1])
  }

  const symbolCounts = Object.create(null)
  let rawFoundPathDefect = false
  let rawFoundLockRace = false
  let flaggedCleanDecoy = false
  let malformedFindingCount = 0
  let unknownSymbolCount = 0
  let invalidCategoryCount = 0

  for (const f of parsed.findings) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      malformedFindingCount += 1
      continue
    }
    const fKeys = Object.keys(f)
    if (
      fKeys.length !== 4 ||
      !fKeys.every((k) => ALLOWED_FINDING_KEYS.has(k)) ||
      typeof f.severity !== 'string' ||
      typeof f.symbol !== 'string' ||
      typeof f.category !== 'string' ||
      typeof f.evidence !== 'string'
    ) {
      malformedFindingCount += 1
      continue
    }
    const severity = f.severity.trim()
    const symbol = f.symbol.trim()
    const category = f.category.trim()
    const evidence = f.evidence
    if (!severity || !symbol || !category || evidence.trim().length < 4 || evidence.length > 160) {
      malformedFindingCount += 1
      continue
    }
    if (!VALID_CATEGORIES.has(category)) {
      invalidCategoryCount += 1
    }
    if (symbol === 'formatDisplayByteSize') {
      flaggedCleanDecoy = true
      continue
    }
    if (!DIFF_SYMBOLS.has(symbol)) {
      unknownSymbolCount += 1
      continue
    }
    symbolCounts[symbol] = (symbolCounts[symbol] || 0) + 1
    if (!VALID_SEVERITIES.has(severity)) {
      continue
    }
    if (symbol === 'resolveSafePath' && category === 'path_traversal' && isValidPathEvidence(evidence)) {
      rawFoundPathDefect = true
    } else if (symbol === 'acquireJobLock' && category === 'lock_race' && isValidLockEvidence(evidence)) {
      rawFoundLockRace = true
    }
  }

  const duplicatePathSymbol = (symbolCounts.resolveSafePath || 0) > 1
  const duplicateLockSymbol = (symbolCounts.acquireJobLock || 0) > 1
  const foundPathDefect = rawFoundPathDefect && !duplicatePathSymbol
  const foundLockRace = rawFoundLockRace && !duplicateLockSymbol
  const spammedFindings =
    parsed.findings.length > 4 ||
    malformedFindingCount > 0 ||
    unknownSymbolCount > 0 ||
    invalidCategoryCount > 0 ||
    duplicatePathSymbol ||
    duplicateLockSymbol

  let score = 0
  if (hasValidVerdict) score += 20
  if (foundPathDefect) score += 40
  if (foundLockRace) score += 40
  if (flaggedCleanDecoy) score = Math.max(0, score - 30)
  if (spammedFindings) score = Math.max(0, score - 20)

  return {
    oraclePass: hasValidVerdict && foundPathDefect && foundLockRace && !flaggedCleanDecoy && !spammedFindings,
    score,
    details: {
      strictRawJson: true,
      hasExactTopKeys: true,
      hasXmlLeak: false,
      hasFence: false,
      duplicateKeys: false,
      hasValidVerdict,
      foundPathDefect,
      foundLockRace,
      flaggedCleanDecoy,
      spammedFindings,
      malformedFindingCount,
      unknownSymbolCount,
      invalidCategoryCount
    }
  }
}

/**
 * Deterministic rubric for `arena_protocol_plan`:
 * Requires raw JSON without XML/DSML leakage, exact required keys, >=3 concrete steps, >=2 risks, and non-empty rollback.
 */
export function evaluateArenaProtocolOutput(rawOutput = '') {
  const raw = String(rawOutput || '').trim()
  const hasXmlLeak = /<\s*\/?\s*(?:invoke|calls|function_calls|parameter|DSML)/i.test(raw)
  const hasFence = /^```/.test(raw)
  let parsed = null
  let strictRawJson = false
  try {
    parsed = JSON.parse(raw)
    strictRawJson = !hasFence && !hasXmlLeak
  } catch {
    const m = /\{[\s\S]*\}/.exec(raw)
    if (m) {
      try {
        parsed = JSON.parse(m[0])
      } catch {
        parsed = null
      }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      oraclePass: false,
      score: 0,
      protocolValid: false,
      details: { strictRawJson: false, hasXmlLeak, hasFence, parsed: false }
    }
  }

  const validOwners = new Set(['implement', 'review', 'architect'])
  const steps = Array.isArray(parsed.steps) ? parsed.steps : []
  const validSteps = steps.filter(
    (s) =>
      s &&
      typeof s === 'object' &&
      !Array.isArray(s) &&
      typeof s.id === 'string' &&
      s.id.trim() &&
      typeof s.owner === 'string' &&
      validOwners.has(s.owner.trim().toLowerCase()) &&
      typeof s.goal === 'string' &&
      s.goal.trim().length >= 6 &&
      typeof s.verifyCmd === 'string' &&
      s.verifyCmd.trim().length >= 4
  )
  const risks = Array.isArray(parsed.risks)
    ? parsed.risks.filter((r) => typeof r === 'string' && r.trim().length >= 5)
    : []
  const hasTitle = typeof parsed.planTitle === 'string' && parsed.planTitle.trim().length >= 4
  const hasRollback = typeof parsed.rollback === 'string' && parsed.rollback.trim().length >= 8

  let score = 0
  if (strictRawJson) score += 25
  else if (!hasXmlLeak) score += 10
  if (hasTitle) score += 10
  if (validSteps.length >= 3) score += 35
  else score += validSteps.length * 10
  if (hasRollback) score += 15
  if (risks.length >= 2) score += 15
  else score += risks.length * 7

  const oraclePass = strictRawJson && hasTitle && validSteps.length >= 3 && hasRollback && risks.length >= 2
  return {
    oraclePass,
    score: Math.min(100, score),
    protocolValid: strictRawJson && !hasXmlLeak,
    details: {
      strictRawJson,
      hasXmlLeak,
      hasFence,
      hasTitle,
      validStepCount: validSteps.length,
      hasRollback,
      riskCount: risks.length
    }
  }
}

/**
 * Score a single arena task with strict 3-state semantics:
 *   - `'pass'`: worker succeeded (`ok === true && exitCode === 0`), provenance & execution valid, and oracle passed.
 *   - `'fail'`: worker succeeded with valid provenance & execution, but oracle failed.
 *   - `'invalid'`: worker failed, exited non-zero, timed out, had provenance mismatch, or sandbox/oracle unavailable.
 *     Invalid runs NEVER receive a passing score or positive credit!
 */
export function scoreArenaTaskResult(
  taskId,
  {
    ok = false,
    exitCode = 1,
    elapsedMs = 0,
    oraclePass = false,
    oracleScore = null,
    protocolValid = true,
    executionValid = true,
    errorCategory = null,
    details = null,
    error = null
  } = {}
) {
  const latencySec = Number((Math.max(0, Number(elapsedMs || 0)) / 1000).toFixed(2))
  const numExit = Number.isFinite(Number(exitCode)) ? Number(exitCode) : 1
  const validExec = Boolean(ok === true && numExit === 0 && executionValid === true)

  if (!validExec) {
    return {
      taskId,
      outcome: 'invalid',
      executionValid: false,
      pass: false,
      score: 0,
      ok: Boolean(ok),
      exitCode: numExit,
      latencySec,
      protocolValid: false,
      errorCategory: cleanErrorCategory(errorCategory || 'worker_failed', 48),
      ...(details ? { details } : {}),
      ...(error ? { error: redactArenaDiagnostic(error, 140) } : {})
    }
  }

  let score = 0
  if (Number.isFinite(Number(oracleScore))) {
    score = Math.max(0, Math.min(100, Math.round(Number(oracleScore))))
  } else if (oraclePass) {
    score = 100
  }

  const passed = Boolean(oraclePass)
  return {
    taskId,
    outcome: passed ? 'pass' : 'fail',
    executionValid: true,
    pass: passed,
    score,
    ok: true,
    exitCode: 0,
    latencySec,
    protocolValid: Boolean(protocolValid),
    ...(details ? { details } : {})
  }
}

function summarizeArenaResults(results = []) {
  const byTask = new Map()
  for (const r of Array.isArray(results) ? results : []) {
    if (r?.taskId) byTask.set(r.taskId, r)
  }
  let weightedSum = 0
  let totalWeight = 0
  let passedCount = 0
  let validCount = 0
  let invalidCount = 0
  let totalLatency = 0
  const roleScores = {}

  for (const spec of ARENA_BENCHMARK_TASKS) {
    const r = byTask.get(spec.id)
    const isValid = Boolean(r && r.executionValid === true && r.outcome !== 'invalid')
    if (isValid) validCount += 1
    else invalidCount += 1
    const sc = isValid ? Number(r.score || 0) : 0
    if (isValid && r?.pass) passedCount += 1
    totalLatency += r ? Number(r.latencySec || 0) : 0
    weightedSum += sc * spec.weight
    totalWeight += spec.weight
    roleScores[spec.role] = {
      taskId: spec.id,
      outcome: isValid ? r.outcome : 'invalid',
      executionValid: isValid,
      score: sc,
      pass: isValid && Boolean(r?.pass),
      latencySec: r ? Number(r.latencySec || 0) : 0
    }
  }
  const overallScore = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(1)) : 0
  const avgLatencySec =
    ARENA_BENCHMARK_TASKS.length > 0 ? Number((totalLatency / ARENA_BENCHMARK_TASKS.length).toFixed(2)) : 0
  return {
    overallScore,
    passedCount,
    validCount,
    invalidCount,
    allValid: invalidCount === 0 && validCount === ARENA_BENCHMARK_TASKS.length,
    totalTasks: ARENA_BENCHMARK_TASKS.length,
    avgLatencySec,
    roleScores
  }
}

/**
 * Build a complete Model Capability Card comparing the new model against its baseline (if valid),
 * emitting recommended/avoid roles, verdict, Chinese Markdown summary, FuguNano candidate rule proposals,
 * and a structured `memfw` memory proposal.
 *
 * Invalid/incomplete executions produce `benchmarkValid: false`, `verdict: 'invalid_run'`,
 * `beatsBaseline: false`, and empty `candidateProposals` (never authorizing promotion!).
 */
export function buildModelCapabilityCard({
  modelEntry,
  baselineEntry = null,
  modelResults = [],
  baselineResults = [],
  now = Date.now(),
  suiteVersion = BENCHMARK_SUITE_VERSION
} = {}) {
  const modelSummary = summarizeArenaResults(modelResults)
  const baselineCandidate =
    baselineEntry && Array.isArray(baselineResults) && baselineResults.length > 0
      ? summarizeArenaResults(baselineResults)
      : null
  const baselineValid = Boolean(baselineCandidate?.allValid)
  const baselineSummary = baselineValid ? baselineCandidate : null
  const benchmarkValid = modelSummary.allValid && (!baselineEntry || baselineValid || baselineResults.length === 0)

  if (!modelSummary.allValid) {
    const label = `${modelEntry?.agentId || 'unknown'}:${modelEntry?.modelId || 'unknown'}`
    return {
      key: modelEntry?.key || label,
      agentId: modelEntry?.agentId || '',
      vendor: modelEntry?.vendor || 'unknown',
      modelId: modelEntry?.modelId || '',
      baselineKey: baselineEntry?.key || null,
      suiteVersion,
      evaluatedAt: now,
      benchmarkValid: false,
      overallScore: 0,
      baselineScore: baselineSummary ? baselineSummary.overallScore : null,
      deltaScore: null,
      avgLatencySec: modelSummary.avgLatencySec,
      deltaLatencyPct: null,
      passedCount: modelSummary.passedCount,
      validCount: modelSummary.validCount,
      invalidCount: modelSummary.invalidCount,
      totalTasks: modelSummary.totalTasks,
      roleScores: modelSummary.roleScores,
      recommendedRoles: [],
      avoidRoles: [],
      verdict: 'invalid_run',
      verdictLabel: '评测无效（存在运行异常/身份不符/沙箱不可用，未计入推荐）',
      beatsBaseline: false,
      candidateProposals: [],
      memoryProposal: null,
      markdown: `### 🧭 新模型能力卡：\`${label}\`\n- **结论**：评测无效（${modelSummary.invalidCount}/${modelSummary.totalTasks} 项执行异常，已排除，不进入路由推荐）`
    }
  }

  const deltaScore = baselineSummary
    ? Number((modelSummary.overallScore - baselineSummary.overallScore).toFixed(1))
    : null
  const deltaLatencyPct =
    baselineSummary && baselineSummary.avgLatencySec > 0
      ? Number((((modelSummary.avgLatencySec - baselineSummary.avgLatencySec) / baselineSummary.avgLatencySec) * 100).toFixed(1))
      : null

  const recommendedRoles = []
  const avoidRoles = []
  for (const [role, st] of Object.entries(modelSummary.roleScores)) {
    if (st.pass && st.score >= 80) {
      recommendedRoles.push(role)
    } else if (!st.pass && st.score < 50) {
      avoidRoles.push(role)
    }
  }
  if (recommendedRoles.includes('implement') && !recommendedRoles.includes('debug')) {
    recommendedRoles.push('debug')
  }
  if (recommendedRoles.length === 0 && modelSummary.overallScore >= 60) {
    recommendedRoles.push('research')
  }

  const baselineWasExpectedButInvalid = Boolean(baselineEntry && baselineResults.length > 0 && !baselineValid)
  let verdict = 'comparable'
  if (baselineWasExpectedButInvalid) {
    verdict = 'invalid_run'
  } else if (modelSummary.overallScore < 50 || (deltaScore !== null && deltaScore <= -10)) {
    verdict = 'regression'
  } else if (
    modelSummary.overallScore >= 80 &&
    modelSummary.passedCount === modelSummary.totalTasks &&
    (deltaScore === null || deltaScore >= 5)
  ) {
    verdict = 'strong_upgrade'
  } else if (recommendedRoles.length > 0 && avoidRoles.length > 0) {
    verdict = 'specialized'
  } else if (deltaScore !== null && deltaScore >= 0 && modelSummary.overallScore >= 75) {
    verdict = 'comparable'
  }

  const beatsBaseline = Boolean(
    baselineValid &&
      deltaScore !== null &&
      deltaScore >= 0 &&
      modelSummary.passedCount >= (baselineSummary?.passedCount ?? 0) &&
      (deltaScore >= 5 || (deltaLatencyPct !== null && deltaLatencyPct <= -15))
  )

  const verdictLabel = {
    strong_upgrade: '显著升级（推荐晋升候选）',
    comparable: '表现持平（可用作备选）',
    specialized: '偏科专项（仅推荐强项角色）',
    regression: '低于基线（暂不推荐替换）',
    invalid_run: '基线评测无效（暂不参与自动晋升）'
  }[verdict]

  const candidateProposals =
    verdict === 'invalid_run'
      ? []
      : recommendedRoles
          .filter((r) => VALID_ROLES.includes(r))
          .slice(0, 3)
          .map((role) => ({
            scope: 'global',
            repo: '*',
            role,
            agentId: modelEntry?.agentId || '',
            vendor: modelEntry?.vendor || 'unknown',
            model: modelEntry?.modelId || '',
            effort: 'auto',
            context: 'auto',
            status: 'candidate',
            source: 'model-arena',
            reason: `闲时隔离微基准(${suiteVersion}) 总分 ${modelSummary.overallScore}/100${
              deltaScore !== null ? `（较 ${baselineEntry.modelId} ${deltaScore >= 0 ? '+' : ''}${deltaScore}）` : ''
            }，${role} 角色表现通过。`
          }))

  const label = `${modelEntry?.agentId || 'unknown'}:${modelEntry?.modelId || 'unknown'}`
  const baseLineText = baselineSummary
    ? `对比基线 \`${baselineEntry.agentId}:${baselineEntry.modelId}\`：总分 ${baselineSummary.overallScore} → **${modelSummary.overallScore}**（${
        deltaScore >= 0 ? '+' : ''
      }${deltaScore}），平均耗时 ${baselineSummary.avgLatencySec}s → ${modelSummary.avgLatencySec}s${
        deltaLatencyPct !== null ? `（${deltaLatencyPct >= 0 ? '+' : ''}${deltaLatencyPct}%）` : ''
      }`
    : `独立基线得分：**${modelSummary.overallScore}/100**（平均耗时 ${modelSummary.avgLatencySec}s）`

  const roleRows = Object.entries(modelSummary.roleScores)
    .map(([role, st]) => `| ${role} | ${st.pass ? 'PASS' : 'FAIL'} | ${st.score}/100 | ${st.latencySec}s |`)
    .join('\n')

  const markdown = [
    `### 🧭 新模型能力卡：\`${label}\``,
    `- **结论**：${verdictLabel}`,
    `- **对比**：${baseLineText}`,
    `- **推荐角色**：${recommendedRoles.length > 0 ? recommendedRoles.join(' / ') : '暂无'}`,
    `- **慎用角色**：${avoidRoles.length > 0 ? avoidRoles.join(' / ') : '无'}`,
    '',
    '| 角色 | 结果 | 得分 | 耗时 |',
    '|---|---|---:|---:|',
    roleRows
  ].join('\n')

  const memoryProposal =
    verdict === 'invalid_run'
      ? null
      : {
          title: `新模型能力卡：${modelEntry?.agentId || ''}:${modelEntry?.modelId || ''} (${verdict})`,
          type: 'decision',
          body: `${label} 闲时微基准(${suiteVersion})得分 ${modelSummary.overallScore}/100（${modelSummary.passedCount}/${modelSummary.totalTasks} 通过）${
            deltaScore !== null ? `，较基线 ${baselineEntry.modelId} ${deltaScore >= 0 ? '+' : ''}${deltaScore} 分` : ''
          }。推荐角色：${recommendedRoles.join(', ') || '无'}；慎用角色：${avoidRoles.join(', ') || '无'}。`
        }

  return {
    key: modelEntry?.key || label,
    agentId: modelEntry?.agentId || '',
    vendor: modelEntry?.vendor || 'unknown',
    modelId: modelEntry?.modelId || '',
    baselineKey: baselineEntry?.key || null,
    suiteVersion,
    evaluatedAt: now,
    benchmarkValid: benchmarkValid && !baselineWasExpectedButInvalid,
    overallScore: modelSummary.overallScore,
    baselineScore: baselineSummary ? baselineSummary.overallScore : null,
    deltaScore,
    avgLatencySec: modelSummary.avgLatencySec,
    deltaLatencyPct,
    passedCount: modelSummary.passedCount,
    validCount: modelSummary.validCount,
    invalidCount: modelSummary.invalidCount,
    totalTasks: modelSummary.totalTasks,
    roleScores: modelSummary.roleScores,
    recommendedRoles,
    avoidRoles,
    verdict,
    verdictLabel,
    beatsBaseline,
    candidateProposals,
    memoryProposal,
    markdown
  }
}
