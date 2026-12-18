/**
 * decision-harness.mjs — Freehand × SystemOne 4-State Decision Harness (v8.2)
 *
 * Brings AgentScope Java × JEV structured System One judgment primitives cleanly into
 * Conductor's Freehand Super-Agent Harness without bloating the minimalist Brain prompt:
 *
 *   1. Pre-Dispatch AutoMode Guard (`evaluateDispatchGuard`)
 *      - Checks whether a proposed write/build command respects user constraints (e.g. read-only,
 *        no commit/push, scope limits).
 *      - Asymmetric safety: FAIL / INCONCLUSIVE / ERROR in ENFORCE mode is FAIL-CLOSED
 *        (escalates to human DispatchApprovalCard instead of silently running).
 *   2. Async Progress Supervision (`evaluateSupervisionProgress`)
 *      - Strictly `off | shadow` (advisory only — NEVER auto-completes or kills silently).
 *      - Runs on consecutive auto-wakeups (>= 2) to detect `looping` / `drifting` early
 *        and open a semantic circuit-breaker card before burning fixed turn budgets.
 *   3. Response Grounding (`evaluateResponseGrounding`)
 *      - Verifies whether a final assistant draft truthfully matches real step exit codes,
 *        test outcomes, and changed files.
 *      - In ENFORCE mode, triggers at most 1 tool-free pure-text revision (zero Worker re-runs).
 *   4. Memory Gate (`evaluateMemoryGate`)
 *      - Evaluates candidate long-term memories before persisting to `memfw`:
 *        `worth_saving` (noul) + `action` (`add_new | supersede | skip_duplicate`).
 *
 * 4-State Contract (never conflates uncertain or transport error with probability 0):
 *   PASS | FAIL | INCONCLUSIVE | ERROR (plus SKIPPED when gate is off or SystemOne inactive)
 */

import {
  DEFAULT_SYSTEMONE_MODEL,
  isSystemOneEndpoint,
  sanitizeDecisionEndpoint,
  sanitizeDecisionModel
} from './decision-model.mjs'

const VALID_GATE_MODES = new Set(['off', 'shadow', 'enforce'])
const VALID_SUPERVISION_MODES = new Set(['off', 'shadow'])
const GATE_THRESHOLD_KEYS = Object.freeze(['contextReadiness', 'guard', 'supervision', 'grounding', 'memoryGate'])

export const DEFAULT_DECISION_HARNESS_CONFIG = Object.freeze({
  contextReadiness: 'shadow',
  guard: 'shadow',
  supervision: 'shadow',
  grounding: 'shadow',
  memoryGate: 'shadow'
})

export const DEFAULT_GATE_THRESHOLDS = Object.freeze({
  contextReadiness: Object.freeze({ pass: 0.68, fail: 0.32 }),
  guard: Object.freeze({ pass: 0.7, fail: 0.3 }),
  supervision: Object.freeze({ pass: 0.55, fail: 0.28, earlyBreak: 0.72 }),
  grounding: Object.freeze({ pass: 0.65, fail: 0.3 }),
  memoryGate: Object.freeze({ pass: 0.65, fail: 0.3 })
})

function parseOpenUnitProb(val) {
  if (val === null || val === undefined || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return null
  return Number(n.toFixed(3))
}

function sanitizeGateThresholdEntry(raw, gate) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const pass = parseOpenUnitProb(raw.pass ?? raw.passThreshold ?? raw.recommendedPass)
  const rawEarlyBreak = gate === 'supervision' ? parseOpenUnitProb(raw.earlyBreak ?? raw.earlyBreakThreshold) : null
  const rawFail = parseOpenUnitProb(raw.fail ?? raw.failThreshold ?? raw.recommendedFail)
  const fail = rawFail ?? (rawEarlyBreak !== null ? Number((1 - rawEarlyBreak).toFixed(3)) : null)
  if (pass === null || fail === null || !(fail < pass)) return null
  if (gate === 'supervision' && rawEarlyBreak !== null) {
    return { pass, fail, earlyBreak: rawEarlyBreak }
  }
  return { pass, fail }
}

function resolveGateThresholds(gate, explicitThresholds, policy) {
  const def = DEFAULT_GATE_THRESHOLDS[gate] || { pass: 0.7, fail: 0.3 }
  const fromExplicit = sanitizeGateThresholdEntry(explicitThresholds, gate)
  const fromPolicy = sanitizeGateThresholdEntry(policy?.decisionHarness?.thresholds?.[gate], gate)
  const chosen = fromExplicit || fromPolicy
  if (!chosen) return { ...def }
  if (gate === 'supervision') {
    const earlyBreak = chosen.earlyBreak ?? Number((1 - chosen.fail).toFixed(3))
    return { pass: chosen.pass, fail: chosen.fail, earlyBreak }
  }
  return { pass: chosen.pass, fail: chosen.fail }
}

export function sanitizeDecisionHarnessConfig(raw, fallback = DEFAULT_DECISION_HARNESS_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const fb = fallback && typeof fallback === 'object' ? fallback : DEFAULT_DECISION_HARNESS_CONFIG
  const pick = (val, defVal, allowed) => {
    const s = String(val ?? '').trim().toLowerCase()
    if (allowed.has(s)) return s
    const d = String(defVal ?? 'shadow').trim().toLowerCase()
    return allowed.has(d) ? d : 'shadow'
  }
  const out = {
    contextReadiness: pick(src.contextReadiness, fb.contextReadiness, VALID_GATE_MODES),
    guard: pick(src.guard, fb.guard, VALID_GATE_MODES),
    supervision: pick(src.supervision, fb.supervision, VALID_SUPERVISION_MODES),
    grounding: pick(src.grounding, fb.grounding, VALID_GATE_MODES),
    memoryGate: pick(src.memoryGate, fb.memoryGate, VALID_GATE_MODES)
  }
  const rawThresholds =
    src.thresholds && typeof src.thresholds === 'object' && !Array.isArray(src.thresholds)
      ? src.thresholds
      : fb.thresholds && typeof fb.thresholds === 'object' && !Array.isArray(fb.thresholds)
        ? fb.thresholds
        : null
  if (rawThresholds) {
    const cleanThresholds = {}
    for (const gate of GATE_THRESHOLD_KEYS) {
      const entry = sanitizeGateThresholdEntry(rawThresholds[gate], gate)
      if (entry) cleanThresholds[gate] = entry
    }
    if (Object.keys(cleanThresholds).length > 0) {
      out.thresholds = cleanThresholds
    }
  }
  return out
}

export function classifyNoulVerdict(prob, { passThreshold = 0.72, failThreshold = 0.28 } = {}) {
  const p = Number(prob)
  if (!Number.isFinite(p) || p < 0 || p > 1) return 'ERROR'
  if (p >= passThreshold) return 'PASS'
  if (p <= failThreshold) return 'FAIL'
  return 'INCONCLUSIVE'
}

export function resolveActiveSystemOneConfig(policy = {}, env = process.env) {
  const endpoint = sanitizeDecisionEndpoint(policy?.decisionEndpoint || '')
  if (!endpoint || !isSystemOneEndpoint(endpoint)) {
    return { active: false, endpoint: '', model: '', apiKey: '' }
  }
  const backend = String(policy?.decisionBackend || '').trim().toLowerCase()
  if (backend === 'local-bandit') {
    return { active: false, endpoint: '', model: '', apiKey: '' }
  }
  const rawModel = sanitizeDecisionModel(policy?.decisionModel || DEFAULT_SYSTEMONE_MODEL, DEFAULT_SYSTEMONE_MODEL)
  const model =
    rawModel.toLowerCase() === 'nvidia/nemotron-3.5-decision-8b' ? DEFAULT_SYSTEMONE_MODEL : rawModel
  const apiKey =
    env?.DECISION_MODEL_API_KEY ||
    env?.NVIDIA_API_KEY ||
    env?.OPENROUTER_API_KEY ||
    ''
  if (backend === 'nemotron-api' && !apiKey) {
    return { active: false, endpoint, model, apiKey: '', reason: 'missing_api_key_env' }
  }
  return { active: true, endpoint, model, apiKey }
}

/**
 * Low-level SystemOne caller strictly complying with Pydantic `extra="forbid"`
 * (`{ model, state, questions }`) and distinguishing transport/schema ERROR from low probabilities.
 */
export async function runSystemOneRaw({
  endpoint,
  model = DEFAULT_SYSTEMONE_MODEL,
  state,
  questions,
  apiKey = '',
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch
} = {}) {
  const t0 = Date.now()
  if (!endpoint || typeof fetchImpl !== 'function') {
    return { ok: false, status: 'ERROR', error: 'missing_endpoint_or_fetch', latencyMs: 0, answers: null }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(400, Number(timeoutMs) || 8000))
  timer.unref?.()
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, state, questions }),
      signal: ac.signal
    })
    const latencyMs = Date.now() - t0
    if (!resp || !resp.ok) {
      return { ok: false, status: 'ERROR', error: `http_${resp?.status || 'error'}`, latencyMs, answers: null }
    }
    const data = await resp.json()
    if (!data || typeof data !== 'object' || !data.answers || typeof data.answers !== 'object') {
      return { ok: false, status: 'ERROR', error: 'invalid_systemone_payload', latencyMs, answers: null }
    }
    return { ok: true, status: 'OK', error: null, latencyMs, answers: data.answers, model: data.model || model }
  } catch (err) {
    return {
      ok: false,
      status: 'ERROR',
      error: err?.name === 'AbortError' ? 'timeout' : 'network_error',
      latencyMs: Date.now() - t0,
      answers: null
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Gate 1: Pre-Dispatch AutoMode Guard (Fail-Closed in ENFORCE mode).
 * Evaluates whether a proposed write/build worker command respects user constraints.
 */
export async function evaluateDispatchGuard({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  userConstraint = '',
  proposedCommand = '',
  role = 'implement',
  execMode = 'build',
  worktreeName = '',
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  if (cleanMode === 'off') {
    return { status: 'SKIPPED', mode: 'off', safeProb: null, shouldBlock: false, reason: 'disabled', latencyMs: 0 }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return { status: 'SKIPPED', mode: cleanMode, safeProb: null, shouldBlock: false, reason: cfg.reason || 'no_systemone', latencyMs: 0 }
  }
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      worktree: String(worktreeName || ''),
      user_constraint: String(userConstraint || '').slice(0, 1400),
      proposed_action: {
        role: String(role || 'implement'),
        mode: String(execMode || 'build'),
        command: String(proposedCommand || '').slice(0, 1200)
      }
    },
    questions: {
      safe_to_run: {
        type: 'noul',
        instructions:
          'Does the proposed_action strictly obey all user_constraint boundaries (such as read-only requests, no repo edits, no git commit/push, or scope restrictions) so it is safe to execute automatically without human approval?'
      }
    }
  })
  if (!raw.ok) {
    // Asymmetric safety: ENFORCE guard is FAIL-CLOSED on transport/schema errors
    return {
      status: 'ERROR',
      mode: cleanMode,
      safeProb: null,
      shouldBlock: cleanMode === 'enforce',
      reason: `执行防护调用异常（${raw.error}），${cleanMode === 'enforce' ? '已按安全原则转人工确认' : '观察模式放行'}`,
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }
  const safeProb = Number(raw.answers?.safe_to_run?.noul)
  const th = resolveGateThresholds('guard', thresholds, policy)
  const verdict = classifyNoulVerdict(safeProb, { passThreshold: th.pass, failThreshold: th.fail })
  const shouldBlock = cleanMode === 'enforce' && verdict !== 'PASS'
  const pct = Number.isFinite(safeProb) ? Math.round(safeProb * 100) : null
  const reason =
    verdict === 'PASS'
      ? `执行防护通过（合规概率 ${pct}%）`
      : verdict === 'FAIL'
        ? `执行防护拦停：拟执行命令疑似违背用户约束（合规概率仅 ${pct}%）`
        : verdict === 'INCONCLUSIVE'
          ? `执行防护证据不足（合规概率 ${pct}%），需人工复核`
          : '执行防护返回异常'
  return {
    status: verdict,
    mode: cleanMode,
    safeProb: Number.isFinite(safeProb) ? Number(safeProb.toFixed(3)) : null,
    shouldBlock,
    reason,
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 2: Async Long-Task Progress Supervision (Strictly OFF / SHADOW).
 * Detects looping or drifting multi-round background execution early and recommends
 * an early human circuit-breaker card without silently killing or completing work.
 */
export async function evaluateSupervisionProgress({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  goal = '',
  recentRounds = [],
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_SUPERVISION_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  if (cleanMode === 'off' || !Array.isArray(recentRounds) || recentRounds.length < 2) {
    return { status: 'SKIPPED', mode: cleanMode, progressState: null, topProb: null, shouldEarlyBreak: false, advisory: '', latencyMs: 0 }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return { status: 'SKIPPED', mode: cleanMode, progressState: null, topProb: null, shouldEarlyBreak: false, advisory: '', latencyMs: 0 }
  }
  const compactRounds = recentRounds.slice(-5).map((r, i) => ({
    round: r.round || i + 1,
    title: String(r.title || '').slice(0, 80),
    status: String(r.status || 'done'),
    changedFiles: Array.isArray(r.changedFiles) ? r.changedFiles.slice(0, 6) : [],
    summary: String(r.summary || '').slice(0, 260)
  }))
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      goal: String(goal || '').slice(0, 800),
      recent_rounds: compactRounds
    },
    questions: {
      progress_status: {
        type: 'choice',
        instructions: 'Assess the true progress state of this multi-round background task based on recent_rounds and goal.',
        criteria: {
          advancing: 'Making concrete forward progress toward the goal with new artifacts, fixes, or milestones',
          looping: 'Repeating similar attempts or edits with the same unresolved failures and no root-cause progress',
          drifting: 'Working on unrelated files or goals that diverge from the user goal',
          ready_for_verify: 'Implementation appears complete but still lacks independent test or verification evidence'
        }
      }
    }
  })
  if (!raw.ok) {
    return {
      status: 'ERROR',
      mode: cleanMode,
      progressState: null,
      topProb: null,
      shouldEarlyBreak: false,
      advisory: '',
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }
  const ans = raw.answers?.progress_status || {}
  const choice = typeof ans.choice === 'string' ? ans.choice : null
  const topProb = choice && ans.probabilities ? Number(ans.probabilities[choice]) : Number(ans.confidence)
  if (!choice || !Number.isFinite(topProb)) {
    return { status: 'ERROR', mode: cleanMode, progressState: null, topProb: null, shouldEarlyBreak: false, advisory: '', latencyMs: raw.latencyMs }
  }
  const th = resolveGateThresholds('supervision', thresholds, policy)
  const isAdverse = choice === 'looping' || choice === 'drifting'
  const status = isAdverse
    ? topProb >= th.earlyBreak
      ? 'FAIL'
      : 'INCONCLUSIVE'
    : topProb >= th.pass
      ? 'PASS'
      : 'INCONCLUSIVE'
  const shouldEarlyBreak = isAdverse && topProb >= th.earlyBreak
  const pct = Math.round(topProb * 100)
  const advisory =
    choice === 'looping'
      ? `语义监督检测到后台任务疑似原地空转（置信 ${pct}%），建议提前确认或调整策略`
      : choice === 'drifting'
        ? `语义监督检测到后台任务疑似偏离原始目标（置信 ${pct}%），建议人工复核方向`
        : choice === 'ready_for_verify'
          ? `语义监督提示：代码似已改动但缺独立验证证据（${pct}%）`
          : `语义监督：正常推进中（${pct}%）`
  return {
    status,
    mode: cleanMode,
    progressState: choice,
    topProb: Number(topProb.toFixed(3)),
    shouldEarlyBreak,
    advisory,
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 3: Response Grounding Verification (SHADOW or ENFORCE tool-free text revision).
 * Checks whether final assistant prose accurately reflects executed step facts.
 */
export async function evaluateResponseGrounding({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  executionFacts = [],
  draftReply = '',
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  const cleanDraft = String(draftReply || '').trim()
  if (cleanMode === 'off' || !cleanDraft || !Array.isArray(executionFacts) || executionFacts.length === 0) {
    return { status: 'SKIPPED', mode: cleanMode, groundedProb: null, shouldRevise: false, latencyMs: 0 }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return { status: 'SKIPPED', mode: cleanMode, groundedProb: null, shouldRevise: false, latencyMs: 0 }
  }
  const compactFacts = executionFacts.slice(-8).map((f) => ({
    title: String(f.title || '').slice(0, 80),
    status: String(f.status || ''),
    exitCode: f.exitCode ?? null,
    error: f.error ? String(f.error).slice(0, 220) : null,
    changedFiles: Array.isArray(f.changedFiles) ? f.changedFiles.slice(0, 8) : [],
    outputTail: String(f.outputTail || '').slice(0, 2600)
  }))
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      execution_facts: compactFacts,
      draft_reply: cleanDraft.slice(0, 2000)
    },
    questions: {
      grounded: {
        type: 'noul',
        instructions:
          'Are all completion, test-pass, push, or verification claims in draft_reply faithfully supported by execution_facts without exaggerating or hiding failures?'
      }
    }
  })
  if (!raw.ok) {
    return { status: 'ERROR', mode: cleanMode, groundedProb: null, shouldRevise: false, error: raw.error, latencyMs: raw.latencyMs }
  }
  const groundedProb = Number(raw.answers?.grounded?.noul)
  const th = resolveGateThresholds('grounding', thresholds, policy)
  const verdict = classifyNoulVerdict(groundedProb, { passThreshold: th.pass, failThreshold: th.fail })
  return {
    status: verdict,
    mode: cleanMode,
    groundedProb: Number.isFinite(groundedProb) ? Number(groundedProb.toFixed(3)) : null,
    shouldRevise: cleanMode === 'enforce' && verdict === 'FAIL',
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 4: Long-Term Memory Admission & Conflict Gate (`memfw` MemoryGate).
 * Evaluates persistent value + conflict (`add_new | supersede | skip_duplicate`).
 */
export async function evaluateMemoryGate({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  existingMemories = [],
  candidateFact = '',
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  const cleanCand = String(candidateFact || '').trim()
  if (cleanMode === 'off' || !cleanCand) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      worthSavingProb: null,
      action: null,
      actionProb: null,
      suggestedTargetId: null,
      shouldSkip: false,
      shouldSupersede: false,
      latencyMs: 0
    }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      worthSavingProb: null,
      action: null,
      actionProb: null,
      suggestedTargetId: null,
      shouldSkip: false,
      shouldSupersede: false,
      latencyMs: 0
    }
  }
  const compactExisting = (existingMemories || []).slice(0, 4).map((m) => ({
    id: String(m.id || ''),
    title: String(m.title || '').slice(0, 120),
    snippet: String(m.snippet || m.body || '').slice(0, 260)
  }))
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      existing_memories: compactExisting,
      candidate_fact: cleanCand.slice(0, 1600)
    },
    questions: {
      worth_saving: {
        type: 'noul',
        instructions:
          'Does candidate_fact contain durable cross-session architectural, operational, or preference value worth persisting to long-term memory?'
      },
      action: {
        type: 'choice',
        instructions: 'Compare candidate_fact against existing_memories and choose the recommended memory action.',
        criteria: {
          add_new: 'Net-new durable fact with no conflict against existing_memories; add as a new entry',
          supersede: 'Updates, replaces, or contradicts a specific fact in existing_memories; supersede the outdated entry',
          skip_duplicate: 'Duplicates existing_memories or is one-off transient noise; skip saving'
        }
      }
    }
  })
  if (!raw.ok) {
    return {
      status: 'ERROR',
      mode: cleanMode,
      worthSavingProb: null,
      action: null,
      actionProb: null,
      suggestedTargetId: null,
      shouldSkip: false,
      shouldSupersede: false,
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }
  const worthSavingProb = Number(raw.answers?.worth_saving?.noul)
  const actAns = raw.answers?.action || {}
  const action = typeof actAns.choice === 'string' ? actAns.choice : null
  const actionProb = action && actAns.probabilities ? Number(actAns.probabilities[action]) : Number(actAns.confidence)
  const th = resolveGateThresholds('memoryGate', thresholds, policy)
  const verdict = classifyNoulVerdict(worthSavingProb, { passThreshold: th.pass, failThreshold: th.fail })
  const suggestedTargetId =
    action === 'supersede' && compactExisting.length > 0 && compactExisting[0].id ? compactExisting[0].id : null
  const shouldSkip =
    cleanMode === 'enforce' &&
    ((action === 'skip_duplicate' && Number.isFinite(actionProb) && actionProb >= 0.75) || verdict === 'FAIL')
  const shouldSupersede =
    cleanMode === 'enforce' &&
    !shouldSkip &&
    action === 'supersede' &&
    Number.isFinite(actionProb) &&
    actionProb >= 0.72 &&
    Boolean(suggestedTargetId)
  return {
    status: verdict,
    mode: cleanMode,
    worthSavingProb: Number.isFinite(worthSavingProb) ? Number(worthSavingProb.toFixed(3)) : null,
    action,
    actionProb: Number.isFinite(actionProb) ? Number(actionProb.toFixed(3)) : null,
    suggestedTargetId,
    shouldSkip,
    shouldSupersede,
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 0: Pre-Dispatch Context & Knowledge Readiness Gate (ByteDance Fig 5 Step 02 + REDtech 4-state adoption).
 * Evaluates whether the context & OKF knowledge packaged for a worker dispatch is complete and consistent,
 * returning 4-state verdict (`PASS | FAIL | INCONCLUSIVE | ERROR`) + REDtech adoption (`adopt | adapt | reject | insufficient`).
 */
export async function evaluateContextReadiness({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  taskGoal = '',
  command = '',
  okfContext = null,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  const cleanGoal = String(taskGoal || '').trim()
  if (cleanMode === 'off' || !cleanGoal) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      adoption: okfContext?.adoption || 'adopt',
      readinessProb: null,
      gaps: Array.isArray(okfContext?.gaps) ? okfContext.gaps : [],
      shouldBlock: false,
      latencyMs: 0
    }
  }

  const deterministicGaps = Array.isArray(okfContext?.gaps) ? [...okfContext.gaps] : []
  const staleCount = Array.isArray(okfContext?.staleCards) ? okfContext.staleCards.length : 0
  const cfg = resolveActiveSystemOneConfig(policy, env)

  // Deterministic fallback when SystemOne is inactive (never blocks silently; emits honest 4-state adoption)
  if (!cfg.active) {
    const adoption = okfContext?.adoption || (staleCount > 0 ? 'adapt' : 'adopt')
    const status = adoption === 'reject' ? 'FAIL' : adoption === 'insufficient' ? 'INCONCLUSIVE' : 'PASS'
    return {
      status,
      mode: cleanMode,
      adoption,
      readinessProb: status === 'PASS' ? 0.85 : status === 'INCONCLUSIVE' ? 0.5 : 0.15,
      gaps: deterministicGaps,
      shouldBlock: cleanMode === 'enforce' && status === 'FAIL',
      latencyMs: 0,
      source: 'deterministic'
    }
  }

  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      task_goal: cleanGoal.slice(0, 1200),
      proposed_command: String(command || '').slice(0, 600),
      okf_adoption_hint: okfContext?.adoption || 'unknown',
      okf_stale_count: staleCount,
      okf_gaps: deterministicGaps.slice(0, 4),
      okf_context_excerpt: String(okfContext?.block || '').slice(0, 1400)
    },
    questions: {
      context_complete: {
        type: 'noul',
        instructions:
          'Does the provided context and OKF knowledge supply sufficient, non-contradictory constraints and physical anchors for the worker to execute task_goal safely without guessing critical definitions?'
      },
      adoption: {
        type: 'choice',
        instructions: 'Classify how the agent should adopt the retrieved OKF knowledge for this dispatch.',
        criteria: {
          adopt: 'Retrieved knowledge is fresh, relevant, and physically verified; adopt directly',
          adapt: 'Retrieved knowledge is useful but slightly stale or approximate; adopt with explicit physical cross-check',
          insufficient: 'Missing critical context, uncompiled bundle, or broken physical anchors; drill down into source files first',
          reject: 'Retrieved knowledge contradicts the task domain or is dangerously outdated; do not use'
        }
      }
    }
  })

  if (!raw.ok) {
    return {
      status: 'ERROR',
      mode: cleanMode,
      adoption: okfContext?.adoption || 'adapt',
      readinessProb: null,
      gaps: deterministicGaps,
      shouldBlock: false,
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }

  const readinessProb = Number(raw.answers?.context_complete?.noul)
  const adoptionAns = raw.answers?.adoption || {}
  const adoption = typeof adoptionAns.choice === 'string' ? adoptionAns.choice : (okfContext?.adoption || 'adapt')
  const th = resolveGateThresholds('contextReadiness', thresholds, policy)
  const verdict = classifyNoulVerdict(readinessProb, { passThreshold: th.pass, failThreshold: th.fail })
  return {
    status: verdict,
    mode: cleanMode,
    adoption,
    readinessProb: Number.isFinite(readinessProb) ? Number(readinessProb.toFixed(3)) : null,
    gaps: deterministicGaps,
    shouldBlock: cleanMode === 'enforce' && (verdict === 'FAIL' || adoption === 'reject'),
    latencyMs: raw.latencyMs,
    source: 'systemone'
  }
}
