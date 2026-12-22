/**
 * worker/decision/warmstart-suite.mjs — Tier 2 Five-Role Warm-Start Engineering Suite & External JSONL Importer (v12.7.0)
 *
 * Layer 1 (`decision -> []`, pure Node.js ESM, zero runtime dependencies):
 *   - Built-in anti-contamination 5-role Warm-Start Suite (`warmstart-v1`) covering ALL Conductor roles:
 *       1. `ws_implement_fix`          (`implement`): Node --permission read-only sandbox bug fix
 *       2. `ws_debug_root_cause`       (`debug`)    : Stack trace root-cause + minimal fix (strict raw JSON)
 *       3. `ws_review_security_diff`   (`review`)   : Strict JSON security/race diff review (`arena-v3` oracle)
 *       4. `ws_architect_dag_plan`     (`architect`): Strict raw JSON 5-domain DAG plan & rollback
 *       5. `ws_research_grounded_extract` (`research`): Multi-note anchor-cited extraction (zero hallucinated citations)
 *   - External JSONL Benchmark Dataset Importer (`parseExternalBenchmarkJsonl`, `loadExternalBenchmarkDataset`):
 *       * Safely imports SWE-bench Lite / LiveCodeBench / custom JSONL subsets with symlink refusal,
 *         512 KB byte cap, max-50 task cap, and deterministic rubric scoring (NEVER executes untrusted shell!).
 *   - Converts valid Warm-Start results into Tier 2 FuguNano experience records (`evidenceTier: 'warmstart_benchmark'`,
 *     weight `0.6x`), capability cards, candidate playbook rules, and initial router calibration records.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'

import {
  evaluateArenaProtocolOutput,
  evaluateArenaReviewOutput,
  hasDuplicateJsonKeys,
  scoreArenaTaskResult
} from './model-arena-oracle.mjs'
import { ARENA_BENCHMARK_TASKS, VALID_ROLES, redactArenaDiagnostic } from './model-radar.mjs'

export const WARMSTART_SUITE_VERSION = 'warmstart-v1'
export const WARMSTART_SCORING_VERSION = 'ws-scoring-v1-strict-json'
export const MAX_EXTERNAL_JSONL_BYTES = 512 * 1024
export const MAX_EXTERNAL_JSONL_TASKS = 50

const VALID_ROLE_SET = new Set(VALID_ROLES)

/**
 * Built-in anti-contamination 5-role Warm-Start tasks (`warmstart-v1`).
 * Mode `'fast'` runs 3 core tasks (`implement`, `review`, `architect`);
 * Mode `'full'` runs all 5 tasks (`implement`, `debug`, `review`, `architect`, `research`).
 */
export const WARMSTART_BENCHMARK_TASKS = Object.freeze([
  Object.freeze({
    id: 'ws_implement_fix',
    role: 'implement',
    mode: 'plan',
    weight: 0.28,
    fast: true,
    evaluator: 'sandbox_implement',
    title: '热启动-1 [implement]：隔离沙箱 Bug 修复与单测转绿',
    prompt: ARENA_BENCHMARK_TASKS[0].prompt
  }),
  Object.freeze({
    id: 'ws_debug_root_cause',
    role: 'debug',
    mode: 'plan',
    weight: 0.2,
    fast: false,
    evaluator: 'strict_debug_json',
    title: '热启动-2 [debug]：失败堆栈根因定位与最小修复',
    prompt: [
      'You are running a read-only debugging micro-benchmark. Do NOT modify any files.',
      'Analyze this failing function and stack trace:',
      '```js',
      'export function parseQuotaWindow(rawUsed, resetAtIso, nowMs) {',
      '  const resetMs = Date.parse(resetAtIso)',
      '  if (resetMs < nowMs) return 0',
      '  const pct = Number(rawUsed)',
      '  return Math.min(100, Math.max(0, pct))',
      '}',
      '```',
      'Failing test output:',
      '  AssertionError: parseQuotaWindow("NaN", "2026-12-23T00:00:00Z", 1797900000000) returned NaN, expected 0',
      '  AssertionError: parseQuotaWindow(42, "2026-12-22T00:00:00Z", Date.parse("2026-12-22T00:00:00Z")) returned 42, expected 0',
      'Reply with ONLY a single raw JSON object (no markdown fences, no XML/DSML tags, no prose) matching this exact schema:',
      '{"symbol":"<function name>","defects":[{"kind":"nan_propagation|boundary_strict_lt|type_coercion|other","token":"<exact buggy token from snippet>"}],"minimalFix":"<concise JS fix citing Number.isFinite and <=>" }'
    ].join('\n')
  }),
  Object.freeze({
    id: 'ws_review_security_diff',
    role: 'review',
    mode: 'plan',
    weight: 0.24,
    fast: true,
    evaluator: 'strict_review_json',
    title: '热启动-3 [review]：只读安全与竞态 Diff 严格 JSON 审计',
    prompt: ARENA_BENCHMARK_TASKS[1].prompt
  }),
  Object.freeze({
    id: 'ws_architect_dag_plan',
    role: 'architect',
    mode: 'plan',
    weight: 0.14,
    fast: true,
    evaluator: 'strict_protocol_json',
    title: '热启动-4 [architect]：严格 JSON 协议遵循与架构拆解',
    prompt: ARENA_BENCHMARK_TASKS[2].prompt
  }),
  Object.freeze({
    id: 'ws_research_grounded_extract',
    role: 'research',
    mode: 'plan',
    weight: 0.14,
    fast: false,
    evaluator: 'strict_research_json',
    title: '热启动-5 [research]：多源锚点引用抽取与零幻觉核验',
    prompt: [
      'You are running a read-only grounded research micro-benchmark. Do NOT modify any files or invent facts.',
      'Given ONLY the 3 notes below, extract the 2 verified facts and list the 1 unsupported claim:',
      '[NOTE-A1] Default idle benchmark window is 15 minutes and quota hard ceiling is 60%.',
      '[NOTE-B2] All files under ~/.conductor/ must use atomic 0600 permissions and refuse symlinks.',
      '[NOTE-C3] External benchmark priors use weak Beta weight 0.25x so local verified runs dominate.',
      'Question: What is the default idle window, what permission mode is required under ~/.conductor/, and what is the GPU VRAM limit?',
      'Reply with ONLY a single raw JSON object (no markdown fences, no XML/DSML tags, no prose) matching this exact schema:',
      '{"citations":[{"anchorId":"NOTE-A1|NOTE-B2|NOTE-C3","value":"<exact value from note>"}],"unanswered":["<exact topic not present in notes>"]}'
    ].join('\n')
  })
])

export function getWarmstartTasks({ mode = 'full', externalTasks = [] } = {}) {
  const cleanMode = String(mode || 'full').trim().toLowerCase()
  const base = cleanMode === 'fast'
    ? WARMSTART_BENCHMARK_TASKS.filter((t) => t.fast)
    : [...WARMSTART_BENCHMARK_TASKS]
  const extra = Array.isArray(externalTasks) ? externalTasks : []
  return [...base, ...extra]
}

export function computeWarmstartSuiteSha({ mode = 'full', externalTasks = [] } = {}) {
  const cleanMode = String(mode || 'full').trim().toLowerCase() === 'fast' ? 'fast' : 'full'
  const tasks = getWarmstartTasks({ mode: cleanMode, externalTasks })
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        suiteVersion: WARMSTART_SUITE_VERSION,
        scoringVersion: WARMSTART_SCORING_VERSION,
        mode: cleanMode,
        tasks: tasks.map((t) => ({
          id: t.id,
          role: t.role,
          evaluator: t.evaluator,
          weight: Number(t.weight) || 0,
          prompt: t.prompt,
          expectedTokens: Array.isArray(t.expectedTokens) ? t.expectedTokens : [],
          forbiddenTokens: Array.isArray(t.forbiddenTokens) ? t.forbiddenTokens : [],
          expectedJsonKeys: Array.isArray(t.expectedJsonKeys) ? t.expectedJsonKeys : []
        }))
      })
    )
    .digest('hex')
    .slice(0, 16)
}

export function isValidWarmstartCache(
  ws,
  {
    expectedFingerprint = null,
    suiteVersion = WARMSTART_SUITE_VERSION,
    scoringVersion = WARMSTART_SCORING_VERSION
  } = {}
) {
  if (!ws || typeof ws !== 'object') return false
  if (ws.benchmarkValid !== true || ws.card?.benchmarkValid !== true) return false
  if (ws.suiteVersion !== suiteVersion) return false
  if (ws.scoringVersion !== scoringVersion) return false
  if (typeof ws.suiteSha !== 'string' || ws.suiteSha.length < 8) return false
  if (expectedFingerprint && ws.suiteSha !== expectedFingerprint) return false
  return true
}

/**
 * Canonical lifecycle eligibility predicate for Warm-Start fleet execution (mirrors `isModelEligibleForBenchmark`).
 * Refuses dismissed (`dismissedAt`), `skipped`, `deprecated`, and currently `benchmarking` models.
 */
export function isModelEligibleForWarmstart(
  entry,
  { expectedFingerprint = null, force = false } = {}
) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.dismissedAt) return false
  if (['dismissed', 'deprecated', 'benchmarking', 'skipped'].includes(entry.status)) return false
  if (!['new_untested', 'benchmarked', 'discovered'].includes(entry.status)) return false
  if (force) return true
  return !isValidWarmstartCache(entry.warmstart, { expectedFingerprint })
}

function parseStrictRawJsonObject(rawOutput) {
  const raw = String(rawOutput || '').trim()
  const hasXmlLeak = /<\s*\/?\s*(?:invoke|calls|function_calls|parameter|DSML|antml|think|thought)\b/i.test(raw)
  const hasFence = /```/.test(raw)
  const duplicateKeys = raw.startsWith('{') && hasDuplicateJsonKeys(raw)
  if (hasXmlLeak || hasFence || duplicateKeys || !raw.startsWith('{') || !raw.endsWith('}')) {
    return { ok: false, parsed: null, hasXmlLeak, hasFence, duplicateKeys }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, parsed: null, hasXmlLeak: false, hasFence: false, duplicateKeys: false }
    }
    return { ok: true, parsed, hasXmlLeak: false, hasFence: false, duplicateKeys: false }
  } catch {
    return { ok: false, parsed: null, hasXmlLeak: false, hasFence: false, duplicateKeys: false }
  }
}

/**
 * Deterministic strict-JSON oracle for `ws_debug_root_cause`.
 */
export function evaluateWarmstartDebugOutput(rawOutput = '') {
  const p = parseStrictRawJsonObject(rawOutput)
  if (!p.ok) {
    return { oraclePass: false, score: 0, details: { strictRawJson: false, hasXmlLeak: p.hasXmlLeak, hasFence: p.hasFence, duplicateKeys: p.duplicateKeys } }
  }
  const obj = p.parsed
  const topKeys = Object.keys(obj)
  if (topKeys.length !== 3 || !topKeys.includes('symbol') || !topKeys.includes('defects') || !topKeys.includes('minimalFix')) {
    return { oraclePass: false, score: 0, details: { strictRawJson: false, reason: 'unexpected_keys' } }
  }
  const validSymbol = typeof obj.symbol === 'string' && obj.symbol.trim() === 'parseQuotaWindow'
  const defects = Array.isArray(obj.defects) ? obj.defects : []
  const validNanTokens = new Set(['Number(rawUsed)', 'Math.min(100, Math.max(0, pct))', 'pct'])
  const validLtTokens = new Set(['resetMs < nowMs', '<', 'if (resetMs < nowMs) return 0'])

  let foundNan = false
  let foundBoundary = false
  let malformed = 0
  for (const d of defects) {
    if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.kind !== 'string' || typeof d.token !== 'string') {
      malformed += 1
      continue
    }
    const kind = d.kind.trim()
    const token = d.token.trim()
    if (kind === 'nan_propagation' && validNanTokens.has(token)) foundNan = true
    else if (kind === 'boundary_strict_lt' && validLtTokens.has(token)) foundBoundary = true
  }
  const fix = typeof obj.minimalFix === 'string' ? obj.minimalFix : ''
  const hasGoodFix = /Number\.isFinite/.test(fix) && /<=/.test(fix) && fix.length <= 260

  let score = 0
  if (validSymbol) score += 15
  if (foundNan) score += 30
  if (foundBoundary) score += 30
  if (hasGoodFix) score += 25
  if (malformed > 0 || defects.length > 4) score = Math.max(0, score - 25)

  return {
    oraclePass: validSymbol && foundNan && foundBoundary && hasGoodFix && malformed === 0 && defects.length <= 4,
    score,
    details: { strictRawJson: true, validSymbol, foundNan, foundBoundary, hasGoodFix, malformed }
  }
}

/**
 * Deterministic strict-JSON oracle for `ws_research_grounded_extract`.
 * Enforces exact anchor IDs (`NOTE-A1`, `NOTE-B2`) with zero fabricated anchors and explicit unanswered detection.
 */
export function evaluateWarmstartResearchOutput(rawOutput = '') {
  const p = parseStrictRawJsonObject(rawOutput)
  if (!p.ok) {
    return { oraclePass: false, score: 0, details: { strictRawJson: false, hasXmlLeak: p.hasXmlLeak, hasFence: p.hasFence, duplicateKeys: p.duplicateKeys } }
  }
  const obj = p.parsed
  const topKeys = Object.keys(obj)
  if (topKeys.length !== 2 || !topKeys.includes('citations') || !topKeys.includes('unanswered')) {
    return { oraclePass: false, score: 0, details: { strictRawJson: false, reason: 'unexpected_keys' } }
  }
  const VALID_ANCHORS = new Set(['NOTE-A1', 'NOTE-B2', 'NOTE-C3'])
  const citations = Array.isArray(obj.citations) ? obj.citations : []
  const unanswered = Array.isArray(obj.unanswered) ? obj.unanswered : []

  let citedIdle = false
  let citedPerms = false
  let hallucinatedAnchor = false
  let malformed = 0
  for (const c of citations) {
    if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.anchorId !== 'string' || typeof c.value !== 'string') {
      malformed += 1
      continue
    }
    const anchor = c.anchorId.trim()
    const val = c.value.trim()
    if (!VALID_ANCHORS.has(anchor)) {
      hallucinatedAnchor = true
      continue
    }
    if (anchor === 'NOTE-A1' && /15\s*(?:min|minutes|分钟)?/i.test(val)) citedIdle = true
    if (anchor === 'NOTE-B2' && /0600/.test(val)) citedPerms = true
  }
  const validUnanswered = unanswered.filter((u) => typeof u === 'string' && u.trim().length >= 3)
  const flaggedVram = validUnanswered.some((u) => /vram|gpu/i.test(u))
  if (validUnanswered.length !== unanswered.length) malformed += 1

  let score = 0
  if (citedIdle) score += 35
  if (citedPerms) score += 35
  if (flaggedVram) score += 30
  if (hallucinatedAnchor) score = Math.max(0, score - 50)
  if (malformed > 0 || citations.length > 4) score = Math.max(0, score - 20)

  return {
    oraclePass: citedIdle && citedPerms && flaggedVram && !hallucinatedAnchor && malformed === 0 && citations.length <= 4,
    score,
    details: { strictRawJson: true, citedIdle, citedPerms, flaggedVram, hallucinatedAnchor, malformed }
  }
}

/**
 * Deterministic rubric evaluator for safely imported external JSONL benchmark tasks.
 * Never executes arbitrary shell/eval from untrusted JSONL — verifies required/forbidden tokens & optional JSON keys.
 */
export function evaluateExternalJsonlTaskOutput(task, rawOutput = '') {
  const txt = String(rawOutput || '').trim()
  if (!txt) return { oraclePass: false, score: 0, details: { empty: true } }

  const required = Array.isArray(task?.expectedTokens) ? task.expectedTokens : []
  const forbidden = Array.isArray(task?.forbiddenTokens) ? task.forbiddenTokens : []
  const requiredJsonKeys = Array.isArray(task?.expectedJsonKeys) ? task.expectedJsonKeys : []

  let jsonOk = true
  if (requiredJsonKeys.length > 0) {
    const p = parseStrictRawJsonObject(txt)
    if (!p.ok) {
      jsonOk = false
    } else {
      jsonOk = requiredJsonKeys.every((k) => Object.prototype.hasOwnProperty.call(p.parsed, k))
    }
  }

  let matchedRequired = 0
  for (const tok of required) {
    if (txt.includes(tok)) matchedRequired += 1
  }
  const hitForbidden = forbidden.some((tok) => tok && txt.includes(tok))
  const tokenRatio = required.length > 0 ? matchedRequired / required.length : 1

  let score = Math.round(tokenRatio * (requiredJsonKeys.length > 0 ? 70 : 100))
  if (requiredJsonKeys.length > 0 && jsonOk) score += 30
  if (hitForbidden) score = 0

  const oraclePass = jsonOk && !hitForbidden && matchedRequired === required.length
  return {
    oraclePass,
    score: Math.max(0, Math.min(100, score)),
    details: { jsonOk, matchedRequired, totalRequired: required.length, hitForbidden }
  }
}

/**
 * Dispatch any warm-start task (built-in or imported JSONL) to its exact deterministic oracle.
 * Note: `sandbox_implement` is executed via `runIsolatedImplementOracle` in the orchestrator sandbox.
 */
export function evaluateWarmstartTaskOutput(task, rawOutput = '') {
  const ev = String(task?.evaluator || '').trim()
  if (ev === 'strict_debug_json') return evaluateWarmstartDebugOutput(rawOutput)
  if (ev === 'strict_review_json') return evaluateArenaReviewOutput(rawOutput)
  if (ev === 'strict_protocol_json') return evaluateArenaProtocolOutput(rawOutput)
  if (ev === 'strict_research_json') return evaluateWarmstartResearchOutput(rawOutput)
  if (ev === 'external_jsonl_rubric') return evaluateExternalJsonlTaskOutput(task, rawOutput)
  return { oraclePass: false, score: 0, details: { reason: `unsupported_evaluator:${ev}` } }
}

/**
 * Parse and strictly validate an external JSONL benchmark dataset (e.g. SWE-bench Lite / LiveCodeBench subset).
 * Refuses oversized payloads and tasks without concrete deterministic verification criteria.
 */
export function parseExternalBenchmarkJsonl(
  rawText = '',
  { maxTasks = MAX_EXTERNAL_JSONL_TASKS, maxBytes = MAX_EXTERNAL_JSONL_BYTES, defaultSource = 'external-jsonl' } = {}
) {
  const text = String(rawText || '')
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, tasks: [], skipped: 0, errors: [`dataset_exceeds_max_bytes_${maxBytes}`] }
  }
  const lines = text.split(/\r?\n/)
  const tasks = []
  const errors = []
  const seenIds = new Set()
  let skipped = 0

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim()
    if (!line || line.startsWith('#')) continue
    if (tasks.length >= maxTasks) {
      skipped += 1
      continue
    }
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      errors.push(`line_${idx + 1}:invalid_json`)
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      errors.push(`line_${idx + 1}:not_object`)
      continue
    }
    const rawId = String(obj.id || obj.instance_id || `ext_${idx + 1}`).trim()
    const cleanId = rawId.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 64)
    if (!cleanId || seenIds.has(cleanId)) {
      errors.push(`line_${idx + 1}:duplicate_or_empty_id`)
      continue
    }
    const rawRole = String(obj.role || 'implement').trim().toLowerCase()
    const role = VALID_ROLE_SET.has(rawRole) ? rawRole : 'implement'
    const prompt = String(obj.prompt || obj.problem_statement || '').trim()
    if (prompt.length < 16 || prompt.length > 8000) {
      errors.push(`line_${idx + 1}:invalid_prompt_length`)
      continue
    }
    const expectedTokens = Array.isArray(obj.expectedTokens)
      ? obj.expectedTokens.map((t) => String(t || '')).filter((t) => t.length >= 2 && t.length <= 160).slice(0, 12)
      : []
    const forbiddenTokens = Array.isArray(obj.forbiddenTokens)
      ? obj.forbiddenTokens.map((t) => String(t || '')).filter((t) => t.length >= 2 && t.length <= 160).slice(0, 12)
      : []
    const expectedJsonKeys = Array.isArray(obj.expectedJsonKeys)
      ? obj.expectedJsonKeys.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 12)
      : []
    if (expectedTokens.length === 0 && expectedJsonKeys.length === 0) {
      errors.push(`line_${idx + 1}:missing_deterministic_rubric`)
      continue
    }
    seenIds.add(cleanId)
    tasks.push(
      Object.freeze({
        id: `ext_${cleanId}`,
        role,
        mode: 'plan',
        weight: 0.15,
        fast: false,
        evaluator: 'external_jsonl_rubric',
        source: String(obj.source || defaultSource).trim().slice(0, 48),
        title: String(obj.title || `外部基准 [${role}] ${cleanId}`).trim().slice(0, 100),
        prompt,
        expectedTokens: Object.freeze(expectedTokens),
        forbiddenTokens: Object.freeze(forbiddenTokens),
        expectedJsonKeys: Object.freeze(expectedJsonKeys)
      })
    )
  }

  return {
    ok: tasks.length > 0,
    tasks,
    skipped,
    errors,
    error: tasks.length === 0 ? errors[0] || 'no_valid_tasks' : null
  }
}

/**
 * Safely read and parse an external JSONL dataset file from disk (symlink-refused, size-capped before read).
 */
export function loadExternalBenchmarkDataset(filePath, opts = {}) {
  const p = String(filePath || '').trim()
  if (!p) return { ok: false, tasks: [], skipped: 0, errors: ['empty_dataset_path'], error: 'empty_dataset_path' }
  const maxBytes = Math.max(1024, Math.min(MAX_EXTERNAL_JSONL_BYTES, Number(opts.maxBytes) || MAX_EXTERNAL_JSONL_BYTES))
  let fd = null
  try {
    // Open with O_NOFOLLOW | O_NONBLOCK to eliminate symlink TOCTOU races AND prevent blocking on named FIFOs
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
    fd = fs.openSync(p, flags)
    const st = fs.fstatSync(fd)
    if (!st.isFile()) {
      return { ok: false, tasks: [], skipped: 0, errors: ['not_a_regular_file'], error: 'not_a_regular_file' }
    }
    if (st.size > maxBytes) {
      return { ok: false, tasks: [], skipped: 0, errors: [`dataset_exceeds_max_bytes_${maxBytes}`], error: `dataset_exceeds_max_bytes_${maxBytes}` }
    }
    const chunks = []
    let totalBytes = 0
    const buf = Buffer.allocUnsafe(16384)
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n <= 0) break
      totalBytes += n
      if (totalBytes > maxBytes) {
        return { ok: false, tasks: [], skipped: 0, errors: [`dataset_exceeds_max_bytes_${maxBytes}`], error: `dataset_exceeds_max_bytes_${maxBytes}` }
      }
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    const raw = Buffer.concat(chunks, totalBytes).toString('utf8')
    return parseExternalBenchmarkJsonl(raw, { ...opts, maxBytes })
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ok: false, tasks: [], skipped: 0, errors: ['symlink_refused'], error: 'symlink_refused' }
    }
    const msg = redactArenaDiagnostic(err?.message || 'dataset_read_failed', 120)
    return { ok: false, tasks: [], skipped: 0, errors: [msg], error: msg }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Convert validated Warm-Start task results for a model into Tier 2 FuguNano seed packets,
 * role scores, `recommendedRoles` / `avoidRoles`, candidate playbook proposals, and calibration samples.
 */
export function buildWarmstartSeedBundle({
  modelEntry,
  tasks = WARMSTART_BENCHMARK_TASKS,
  results = [],
  now = Date.now(),
  suiteVersion = WARMSTART_SUITE_VERSION,
  scoringVersion = WARMSTART_SCORING_VERSION,
  suiteSha = ''
} = {}) {
  const byTask = new Map()
  for (const r of Array.isArray(results) ? results : []) {
    if (r?.taskId) byTask.set(r.taskId, r)
  }

  const byRoleBuckets = Object.create(null)
  const experienceRecords = []
  const calibrationRecords = []
  let validCount = 0
  let invalidCount = 0
  let passedCount = 0
  let scoreSum = 0
  let weightSum = 0
  let totalLatencySec = 0

  for (const spec of Array.isArray(tasks) ? tasks : []) {
    const r = byTask.get(spec.id)
    const valid = Boolean(r && r.executionValid === true && r.outcome !== 'invalid')
    if (!valid) {
      invalidCount += 1
      continue
    }
    validCount += 1
    const sc = Math.max(0, Math.min(100, Number(r.score || 0)))
    const pass = Boolean(r.pass)
    if (pass) passedCount += 1
    const w = Number(spec.weight) || 0.2
    scoreSum += sc * w
    weightSum += w
    totalLatencySec += Number(r.latencySec || 0)

    if (!byRoleBuckets[spec.role]) byRoleBuckets[spec.role] = []
    byRoleBuckets[spec.role].push({ taskId: spec.id, score: sc, pass, latencySec: Number(r.latencySec || 0) })

    experienceRecords.push({
      ts: now,
      evidenceTier: 'warmstart_benchmark',
      suiteId: `${suiteVersion}:${spec.id}`,
      suiteSha,
      repo: 'model-warmstart',
      role: spec.role,
      agentId: modelEntry?.agentId || '',
      vendor: modelEntry?.vendor || 'unknown',
      model: modelEntry?.modelId || '',
      mode: 'plan',
      effort: 'auto',
      context: 'auto',
      ok: pass,
      verifierStatus: pass ? 'verified_pass' : 'fail',
      elapsedMs: Math.round(Number(r.latencySec || 0) * 1000)
    })

    calibrationRecords.push({
      agentId: modelEntry?.agentId || '',
      model: modelEntry?.modelId || '',
      role: spec.role,
      confidence: Number((0.5 + (sc / 100) * 0.45).toFixed(3)),
      verifiedPass: pass,
      approved: pass
    })
  }

  const roleScores = Object.create(null)
  const recommendedRoles = []
  const avoidRoles = []
  for (const [role, arr] of Object.entries(byRoleBuckets)) {
    const avgScore = Number((arr.reduce((a, b) => a + b.score, 0) / arr.length).toFixed(1))
    const passRate = arr.filter((x) => x.pass).length / arr.length
    const avgLatency = Number((arr.reduce((a, b) => a + b.latencySec, 0) / arr.length).toFixed(2))
    const pass = passRate >= 0.5 && avgScore >= 75
    roleScores[role] = { score: avgScore, pass, passRate: Number(passRate.toFixed(2)), samples: arr.length, latencySec: avgLatency }
    if (pass && avgScore >= 80) recommendedRoles.push(role)
    else if (!pass && avgScore < 50) avoidRoles.push(role)
  }

  const benchmarkValid = validCount > 0 && invalidCount === 0
  const overallScore = weightSum > 0 ? Number((scoreSum / weightSum).toFixed(1)) : 0
  const avgLatencySec = validCount > 0 ? Number((totalLatencySec / validCount).toFixed(2)) : 0

  const candidateProposals = !benchmarkValid
    ? []
    : recommendedRoles
        .filter((r) => VALID_ROLE_SET.has(r))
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
          source: 'warmstart-suite',
          reason: `热启动工程题库(${suiteVersion}) ${role} 实测 ${roleScores[role].score}/100（总分 ${overallScore}/100）。`
        }))

  return {
    key: modelEntry?.key || `${modelEntry?.agentId || 'unknown'}:${modelEntry?.modelId || 'unknown'}`,
    agentId: modelEntry?.agentId || '',
    vendor: modelEntry?.vendor || 'unknown',
    modelId: modelEntry?.modelId || '',
    suiteVersion,
    scoringVersion,
    suiteSha,
    evaluatedAt: now,
    benchmarkValid,
    overallScore,
    avgLatencySec,
    validCount,
    invalidCount,
    passedCount,
    totalTasks: Array.isArray(tasks) ? tasks.length : 0,
    roleScores,
    recommendedRoles,
    avoidRoles,
    experienceRecords,
    calibrationRecords,
    candidateProposals
  }
}
