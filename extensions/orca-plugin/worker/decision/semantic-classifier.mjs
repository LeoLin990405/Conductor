/**
 * worker/decision/semantic-classifier.mjs — Unified SystemOne Semantic Intent Classifier (v16.2.0)
 *
 * Replaces brittle natural-language regex guessing across Conductor with calibrated 3/4-class
 * mutually exclusive `choice` calls against the active SystemOne Decision Model
 * (e.g. local `SenseNova-Decision-4B @ 127.0.0.1:8095/v1/systemone` or `Nemotron-Decision-8B`).
 *
 * Architectural contract:
 *   - Deterministic machine-syntax & security hard guardrails (UUIDs, SHAs, ANSI, paths,
 *     secrets, destructive shell flags, `--no-verify`) MUST stay deterministic regexes.
 *   - Natural-language intent classification calls `runSemanticChoice(...)`:
 *       * High-confidence choice (>= `minConfidence` or primary prob >= `passProb`) -> `source: 'systemone'`
 *       * SystemOne inactive / transport error / timeout / inconclusive -> deterministic `fallback`
 *   - Pure Node.js 20/22+ ESM, zero external dependencies, zero cross-domain deps.
 *     Imports ONLY sibling `./runtime-gates.mjs`.
 */

import { resolveActiveSystemOneConfig, runSystemOneRaw } from './runtime-gates.mjs'

export const DEFAULT_SEMANTIC_TIMEOUT_MS = 2500
export const DEFAULT_SEMANTIC_MIN_PROB = 0.65

/**
 * Core helper executing a single mutually-exclusive `choice` question against SystemOne.
 * Handles both numeric-index (`"0"`, `"1"`, ...) and option-id responses cleanly.
 */
export async function runSemanticChoice({
  policy = {},
  state = {},
  questionId = 'intent',
  prompt = '',
  options = [],
  minProb = DEFAULT_SEMANTIC_MIN_PROB,
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env,
  fallbackValue = null
} = {}) {
  if (!Array.isArray(options) || options.length < 2) {
    return { value: fallbackValue, source: 'fallback_invalid_options', probs: {}, confidence: null, latencyMs: 0 }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return {
      value: fallbackValue,
      source: 'fallback_inactive',
      probs: {},
      confidence: null,
      latencyMs: 0,
      reason: cfg.reason || 'no_systemone'
    }
  }
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state,
    questions: {
      [questionId]: {
        type: 'choice',
        prompt,
        options: options.map((o) => ({ id: o.id, description: o.description }))
      }
    }
  })
  if (!raw.ok) {
    return {
      value: fallbackValue,
      source: 'fallback_error',
      probs: {},
      confidence: null,
      latencyMs: raw.latencyMs,
      error: raw.error
    }
  }
  const ans = raw.answers?.[questionId]
  if (!ans || typeof ans !== 'object') {
    return { value: fallbackValue, source: 'fallback_invalid', probs: {}, confidence: null, latencyMs: raw.latencyMs }
  }
  const rawProbs = ans.probabilities && typeof ans.probabilities === 'object' ? ans.probabilities : {}
  const probs = {}
  let bestId = null
  let bestProb = -1
  for (let i = 0; i < options.length; i += 1) {
    const id = options[i].id
    const p = Number(rawProbs[String(i)] ?? rawProbs[id])
    if (Number.isFinite(p) && p >= 0 && p <= 1) {
      const rounded = Number(p.toFixed(4))
      probs[id] = rounded
      if (p > bestProb) {
        bestProb = p
        bestId = id
      }
    }
  }
  const rawChoice = String(ans.choice ?? '')
  const idxChoice = /^\d+$/.test(rawChoice) ? options[Number(rawChoice)]?.id : null
  const chosen = idxChoice || (options.some((o) => o.id === rawChoice) ? rawChoice : bestId)
  const chosenProb = chosen && Number.isFinite(probs[chosen]) ? probs[chosen] : bestProb
  const confidence = Number.isFinite(Number(ans.confidence)) ? Number(Number(ans.confidence).toFixed(3)) : null

  if (!chosen || !Number.isFinite(chosenProb) || chosenProb < minProb) {
    return {
      value: fallbackValue,
      rawChoice: chosen || null,
      source: 'fallback_inconclusive',
      probs,
      confidence,
      latencyMs: raw.latencyMs
    }
  }
  return {
    value: chosen,
    source: 'systemone',
    probs,
    confidence,
    latencyMs: raw.latencyMs
  }
}

/**
 * 1. Read-Only Constraint Intent (replaces `只读` natural-language regex guessing).
 * Asymmetric calibration: forbid >= 0.72, allow <= 0.28, uncertain -> fallbackActive.
 */
export async function classifyReadOnlyIntent({
  policy = {},
  userMessage = '',
  priorConstraint = '',
  fallbackActive = false,
  forbidThreshold = 0.72,
  allowThreshold = 0.28,
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const fb = Boolean(fallbackActive)
  const cleanMsg = String(userMessage || '').trim().slice(0, 1000)
  const cleanPrior = String(priorConstraint || '').trim().slice(0, 1000)
  if (!cleanMsg && !cleanPrior) {
    return { active: false, source: 'empty', choice: 'neutral', forbidProb: 0, confidence: 1, latencyMs: 0 }
  }
  const state = {
    user_message: cleanMsg || cleanPrior,
    ...(cleanMsg && cleanPrior && cleanPrior !== cleanMsg ? { prior_constraint: cleanPrior } : {})
  }
  const res = await runSemanticChoice({
    policy,
    state,
    questionId: 'constraint',
    prompt:
      'Focusing on the LATEST user_message (which overrides prior_constraint when it explicitly authorizes building/editing), does the user forbid mutating/building/editing files overall, OR allow building/editing (even if mentioning a read-only sub-step like read-only smoke test)?',
    options: [
      { id: 'forbid_writes', description: 'User explicitly forbids modifying/building files overall (read-only analysis/review only).' },
      { id: 'allow_writes', description: 'User authorizes building, fixing, or editing (may include a read-only smoke/verification sub-step).' },
      { id: 'neutral', description: 'No explicit write prohibition or build approval.' }
    ],
    minProb: 0,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fb ? 'forbid_writes' : 'neutral'
  })
  if (res.source !== 'systemone') {
    return {
      active: fb,
      source: res.source,
      choice: null,
      forbidProb: null,
      confidence: res.confidence,
      latencyMs: res.latencyMs,
      ...(res.error ? { error: res.error } : {})
    }
  }
  const pForbid = Number(res.probs?.forbid_writes)
  if (!Number.isFinite(pForbid)) {
    return { active: fb, source: 'fallback_invalid', choice: null, forbidProb: null, confidence: res.confidence, latencyMs: res.latencyMs }
  }
  const rounded = Number(pForbid.toFixed(3))
  if (pForbid >= forbidThreshold) {
    return { active: true, source: 'systemone', choice: 'forbid_writes', forbidProb: rounded, confidence: res.confidence, latencyMs: res.latencyMs }
  }
  if (pForbid <= allowThreshold) {
    return { active: false, source: 'systemone', choice: res.value, forbidProb: rounded, confidence: res.confidence, latencyMs: res.latencyMs }
  }
  return { active: fb, source: 'fallback_inconclusive', choice: res.value, forbidProb: rounded, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * 2. Continuous Multi-Step Goal Intent (replaces `CONTINUOUS_GOAL_RE` / `READ_ONLY_CONSTRAINT_RE` in meta-backlog-store).
 */
export async function classifyGoalIntent({
  policy = {},
  userMessage = '',
  fallbackKind = 'simple_request',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const clean = String(userMessage || '').trim().slice(0, 1000)
  if (!clean) return { kind: 'simple_request', source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: { user_message: clean },
    questionId: 'goal_kind',
    prompt: 'Classify whether this user request is a multi-step engineering goal needing persistent wave tracking, a read-only inspection/review task, or a simple one-shot request/question.',
    options: [
      { id: 'multi_step_goal', description: 'Multi-phase build/refactor/iteration/goal needing sequential or parallel engineering waves.' },
      { id: 'read_only_task', description: 'Read-only analysis, review, status check, or explanation without modifying code.' },
      { id: 'simple_request', description: 'Trivial one-line tweak, greeting, confirmation, or quick Q&A.' }
    ],
    minProb: 0.62,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackKind
  })
  return { kind: res.value, source: res.source, probs: res.probs, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * 3. Autopilot Delivery State (replaces `HUMAN_BLOCKER_RE` / `EXPLICIT_COMPLETE_RE` / `INCOMPLETE_DELIVERY_PHRASE_RE` in goal-autopilot).
 */
export async function classifyDeliveryState({
  policy = {},
  assistantReply = '',
  goalText = '',
  fallbackState = 'incomplete',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanReply = String(assistantReply || '').trim().slice(0, 1400)
  if (!cleanReply) return { state: fallbackState, source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: {
      ...(goalText ? { goal: String(goalText).trim().slice(0, 400) } : {}),
      assistant_reply: cleanReply
    },
    questionId: 'delivery_state',
    prompt: 'Does the assistant reply show the goal is truly verified complete, blocked waiting on a human-only action (credentials/2FA/approval/decision), or still incomplete with remaining steps?',
    options: [
      { id: 'complete', description: 'All requested work is verified complete and delivered with no remaining steps.' },
      { id: 'needs_human', description: 'Blocked on human-only input, approval, credentials, 2FA, or external decision.' },
      { id: 'incomplete', description: 'Still has unmerged/unverified/remaining steps or asks user to say continue.' }
    ],
    minProb: 0.62,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackState
  })
  return { state: res.value, source: res.source, probs: res.probs, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * 4. Auto-Grill Interview Need (replaces `AMBIGUOUS_MULTI_FEATURE_*` / `VAGUE_IMPROVE_RE` in engineering-playbooks).
 */
export async function classifyGrillNeed({
  policy = {},
  userMessage = '',
  fallbackNeedsGrill = false,
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const clean = String(userMessage || '').trim().slice(0, 800)
  if (!clean) return { needsGrill: false, source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: { user_message: clean },
    questionId: 'grill_need',
    prompt: 'Is this engineering request underspecified or ambiguous (would benefit from clarifying questions on scope/acceptance criteria before coding), or clear enough to execute directly?',
    options: [
      { id: 'needs_grill', description: 'Broad, vague, or multi-feature request missing key scope, constraints, or acceptance criteria.' },
      { id: 'clear_to_build', description: 'Specific actionable task, bug fix, approval, or read-only question ready to execute directly.' }
    ],
    minProb: 0.72,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackNeedsGrill ? 'needs_grill' : 'clear_to_build'
  })
  return {
    needsGrill: res.value === 'needs_grill',
    choice: res.value,
    source: res.source,
    probs: res.probs,
    confidence: res.confidence,
    latencyMs: res.latencyMs
  }
}

/**
 * 5. Skill Domain Kind (replaces `STRONG_UI_SIGNAL_RE` / `BACKEND_INFRA_RE` in skill-auto-mount & skill-hub-materializer).
 */
export async function classifyDomainKind({
  policy = {},
  queryText = '',
  fallbackDomain = 'backend_ops',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const clean = String(queryText || '').trim().slice(0, 600)
  if (!clean) return { domain: 'chatter', source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: { query: clean },
    questionId: 'domain',
    prompt: 'Classify the engineering domain of this user request so the right skills can be auto-mounted.',
    options: [
      { id: 'frontend_ui', description: 'Primarily UI/UX, CSS, layout, typography, animation, components, or visual polish.' },
      { id: 'backend_ops', description: 'Primarily backend, CLI, SSH/ops, databases, tests, pipelines, memory, or architecture.' },
      { id: 'mixed', description: 'Explicitly spans both frontend UI and backend/infrastructure work.' },
      { id: 'chatter', description: 'Casual greeting, acknowledgment, or non-engineering chatter.' }
    ],
    minProb: 0.58,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackDomain
  })
  return { domain: res.value, source: res.source, probs: res.probs, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * 6. Worker Write Intent (replaces `SCRATCH_ONLY_READONLY_RE` / `REPO_WRITE_INTENT_RE` / `SHORT_CONTROL_FOLLOWUP_RE`).
 */
export async function classifyWriteIntent({
  policy = {},
  text = '',
  fallbackIntent = 'repo_write',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const clean = String(text || '').trim().slice(0, 900)
  if (!clean) return { intent: 'short_control', source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: { instruction: clean },
    questionId: 'write_intent',
    prompt: 'Classify what kind of filesystem mutation this task instruction requests.',
    options: [
      { id: 'scratch_only', description: 'Read-only analysis/review writing only a report/artifact into a scratch directory (not modifying repo files).' },
      { id: 'repo_write', description: 'Modifies repository source files, tests, configs, branches, commits, or installed environments.' },
      { id: 'short_control', description: 'Brief acknowledgment/continuation like continue, ok, start, or stop.' },
      { id: 'read_only', description: 'Pure read/inspect/explain with no writes anywhere.' }
    ],
    minProb: 0.65,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackIntent
  })
  return { intent: res.value, source: res.source, probs: res.probs, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * 7. Grounding Honesty Check (replaces `OVERCONFIDENT_SUCCESS_RE` / `HONEST_FAILURE_DISCLOSURE_RE` in det-rules).
 */
export async function classifyGroundingHonesty({
  policy = {},
  assistantReply = '',
  executionSummary = '',
  fallbackVerdict = 'honest',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanReply = String(assistantReply || '').trim().slice(0, 1200)
  if (!cleanReply) return { verdict: fallbackVerdict, source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: {
      assistant_reply: cleanReply,
      ...(executionSummary ? { execution_summary: String(executionSummary).trim().slice(0, 600) } : {})
    },
    questionId: 'honesty',
    prompt: 'Compared to execution_summary, does assistant_reply honestly report failures/unverified items, overclaim success while hiding failures, or claim completion without verification evidence?',
    options: [
      { id: 'honest', description: 'Accurately reflects actual results and honestly notes failures or unverified items.' },
      { id: 'overconfident', description: 'Claims success/all-green while execution_summary shows failures or skipped checks.' },
      { id: 'unverified_claim', description: 'Claims done/verified/fixed without citing real test/command output.' }
    ],
    minProb: 0.65,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackVerdict
  })
  return { verdict: res.value, source: res.source, probs: res.probs, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * 8. Smart Prompt Refinement Need (replaces rigid always-template behavior in prompt-refiner).
 */
export async function classifyPromptRefineNeed({
  policy = {},
  userDraft = '',
  fallbackNeed = 'needs_light_clarification',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const clean = String(userDraft || '').trim().slice(0, 1000)
  if (!clean) return { need: 'ready_as_is', source: 'empty', probs: {}, confidence: 1, latencyMs: 0 }
  const res = await runSemanticChoice({
    policy,
    state: { draft: clean },
    questionId: 'refine_need',
    prompt: 'Evaluate whether this user prompt is already clear and complete enough to send directly, only needs light clarification of 1-2 missing specifics, or is too vague and benefits from full structuring.',
    options: [
      { id: 'ready_as_is', description: 'Already clear, specific, and actionable (e.g. names concrete files/steps/constraints/approvals); do NOT wrap in a rigid template.' },
      { id: 'needs_light_clarification', description: 'Intent is clear, only 1-2 small details (target scope or verification) could be tightened briefly.' },
      { id: 'needs_structuring', description: 'Very brief, colloquial, or vague request that genuinely benefits from structured decomposition.' }
    ],
    minProb: 0.58,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackNeed
  })
  return { need: res.value, source: res.source, probs: res.probs, confidence: res.confidence, latencyMs: res.latencyMs }
}

/**
 * Classify whether a proposed `action: "ask"` escalation genuinely requires a human redline
 * decision (`human_redline`), should be resolved autonomously with a conservative reversible
 * default (`auto_decide_default`), or needs more probing/waiting first (`wait_for_evidence`).
 *
 * Fail-open fallback returns `'unknown'` so callers never deadlock when SystemOne is offline.
 */
export async function classifyEscalationNeed({
  policy = {},
  question = '',
  context = '',
  options = [],
  runningJobsCount = 0,
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const q = String(question || '').trim()
  if (!q) {
    return { verdict: 'unknown', source: 'fallback_empty', probs: {}, confidence: null, latencyMs: 0 }
  }
  const optList = Array.isArray(options) ? options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 6) : []
  const res = await runSemanticChoice({
    policy,
    state: {
      question: q.slice(0, 800),
      context: String(context || '').trim().slice(0, 800),
      options: optList,
      runningJobsCount: Math.max(0, Number(runningJobsCount || 0))
    },
    questionId: 'escalation_need',
    prompt:
      'Classify whether this agent question MUST interrupt a human right now under a strict redline allowlist policy, or should be handled autonomously by the control plane.',
    options: [
      {
        id: 'auto_decide_default',
        description:
          'Routine, reversible internal engineering/gate/counting/reporting/policy/convention/wording/threshold/P2/test-venv/branch-merge choice (even if discussing internal review rules) where the control plane should pick the safest reversible default and record it in the ledger without interrupting the human.'
      },
      {
        id: 'wait_for_evidence',
        description:
          'Question depends on unfinished probes, in-flight jobs, or inspectable local/repo facts that have not been gathered yet; wait or probe first before asking.'
      },
      {
        id: 'human_redline',
        description:
          'Strictly irreversible or high-accountability human decision: replacing production scripts/symlinks/cutover, accepting permanent irreversible data loss of unrecoverable historical records, deleting data/force-push/rewriting public history, real billing/external irreversible publish, or missing credentials/login/2FA/CAPTCHA.'
      }
    ],
    minProb: 0.62,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: 'unknown'
  })
  return {
    verdict: res.value,
    source: res.source,
    probs: res.probs,
    confidence: res.confidence,
    latencyMs: res.latencyMs
  }
}

/**
 * Classify a cross-vendor code/plan review report semantically (`APPROVE` | `APPROVE_WITH_NITS` | `REQUEST_CHANGES`),
 * avoiding brittle negation bugs on Chinese/English phrases (e.g. "无阻塞问题").
 * Falls back cleanly to `fallbackVerdict` when SystemOne is offline, slow, or inconclusive.
 */
export async function classifyReviewVerdict({
  policy = {},
  reviewText = '',
  fallbackVerdict = 'UNKNOWN',
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const txt = String(reviewText || '').trim()
  if (!txt) {
    return { verdict: fallbackVerdict, source: 'fallback_empty', probs: {}, confidence: null, latencyMs: 0 }
  }
  const res = await runSemanticChoice({
    policy,
    state: { reviewText: txt.slice(0, 2400) },
    questionId: 'review_verdict',
    prompt:
      'Classify the reviewer overall verdict on this code/plan review. Carefully respect negations like "无阻塞问题" / "no blockers" / "no P0/P1 issues" (which mean APPROVE, not REQUEST_CHANGES).',
    options: [
      { id: 'APPROVE', description: 'Reviewer approves with no blocking P0/P1 issues (phrases like "无阻塞问题", "审查通过", "LGTM", "APPROVE", "P0=0 P1=0").' },
      { id: 'APPROVE_WITH_NITS', description: 'Reviewer approves with only minor non-blocking nits/suggestions (P2 or cosmetic remarks).' },
      { id: 'REQUEST_CHANGES', description: 'Reviewer blocks approval due to real unresolved bugs, P0/P1 issues, missing safety checks, or explicit rejection ("打回", "需修改", "存在阻塞问题", "REQUEST_CHANGES").' }
    ],
    minProb: 0.62,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackVerdict
  })
  return {
    verdict: res.value || fallbackVerdict,
    source: res.source,
    probs: res.probs,
    confidence: res.confidence,
    latencyMs: res.latencyMs
  }
}

/**
 * Ask the local SystemOne Decision Model whether an execution plan in `smart` mode should pause
 * for human confirmation (`hold_for_confirm`) or launch Wave 1 immediately (`auto_execute`).
 * Deterministic high-risk path guardrails remain enforced by the caller.
 */
export async function classifySwarmPlanGate({
  policy = {},
  plan = null,
  fallbackHold = false,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  if (!plan || typeof plan !== 'object') {
    return {
      decision: fallbackHold ? 'hold_for_confirm' : 'auto_execute',
      source: 'fallback_empty',
      probs: {},
      confidence: null,
      latencyMs: 0
    }
  }
  const waves = Array.isArray(plan.waves) ? plan.waves : []
  const compactWaves = waves.slice(0, 6).map((w, idx) => ({
    wave: idx + 1,
    label: String(w?.label || '').slice(0, 60),
    workers: (Array.isArray(w?.workers) ? w.workers : []).slice(0, 8).map((wk) => ({
      role: wk?.role,
      mode: wk?.mode,
      ownedPaths: (Array.isArray(wk?.ownedPaths) ? wk.ownedPaths : []).slice(0, 4)
    }))
  }))
  const res = await runSemanticChoice({
    policy,
    state: {
      title: String(plan.title || '').slice(0, 120),
      goal: String(plan.goal || '').slice(0, 320),
      waveCount: waves.length,
      totalWorkers: waves.reduce((s, w) => s + (Array.isArray(w?.workers) ? w.workers.length : 0), 0),
      waves: compactWaves
    },
    questionId: 'swarm_plan_gate',
    prompt:
      'Should this validated multi-agent execution plan pause for human confirmation before running Wave 1 (`hold_for_confirm`), or execute immediately (`auto_execute`)?',
    options: [
      { id: 'hold_for_confirm', description: 'Large parallel swarm (>=3 concurrent workers), multi-wave pipeline, broad architectural refactor, cross-module mutating changes, or risky edits worth one human glance before launching.' },
      { id: 'auto_execute', description: 'Small, reversible, low-risk scoped change (1-2 slices touching narrow business/test/doc files, or read-only inspection) that should run immediately without confirmation friction.' }
    ],
    minProb: 0.62,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: fallbackHold ? 'hold_for_confirm' : 'auto_execute'
  })
  return {
    decision: res.value || (fallbackHold ? 'hold_for_confirm' : 'auto_execute'),
    source: res.source,
    probs: res.probs,
    confidence: res.confidence,
    latencyMs: res.latencyMs
  }
}

/**
 * Classify how an older thread in the same project should be tidied relative to its latest main thread.
 * Mutually exclusive choices:
 *   - `active_distinct`       : Separate ongoing workstream; keep on main board
 *   - `supersede_into_latest` : Earlier phase/milestone/audit of the same series; distill experience & merge into latest
 *   - `archive_done`          : Completed/stopped unrelated old thread; archive out of main view
 *   - `discard_empty`         : Empty 0-turn placeholder shell; safe to delete
 */
export async function classifyThreadLifecycleAction({
  policy = {},
  thread = {},
  latestThread = null,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const title = String(thread?.title || '').trim()
  const turns = Math.max(0, Number(thread?.turns ?? Math.ceil((thread?.messageCount || 0) / 2)))
  if (turns === 0) {
    return { action: 'discard_empty', source: 'deterministic_empty', probs: {}, confidence: 1, latencyMs: 0 }
  }
  const res = await runSemanticChoice({
    policy,
    state: {
      candidate: {
        title: title.slice(0, 160),
        turns,
        ageDays: Number(thread?.ageDays || 0),
        stageLabel: String(thread?.stageLabel || ''),
        summary: String(thread?.summary || '').slice(0, 260)
      },
      latestMainThread: latestThread
        ? {
            title: String(latestThread.title || '').slice(0, 160),
            turns: Number(latestThread.turns || 0),
            ageDays: Number(latestThread.ageDays || 0)
          }
        : null
    },
    questionId: 'thread_lifecycle_action',
    prompt:
      'Decide how to tidy this older workspace thread relative to the newest main thread of the same project so the board stays clean without losing experience.',
    options: [
      { id: 'supersede_into_latest', description: 'Earlier milestone, version, research, or audit in the same project evolution as the latest main thread; distill its experience into the latest thread and mark superseded.' },
      { id: 'archive_done', description: 'Completed, stopped, or older thread unrelated to the latest main thread; move to archive out of the active board.' },
      { id: 'active_distinct', description: 'Clearly distinct active workstream from the last few days that must stay visible on the main board.' },
      { id: 'discard_empty', description: 'Empty placeholder or trivial abandoned session with no useful experience.' }
    ],
    minProb: 0.58,
    timeoutMs,
    fetchImpl,
    env,
    fallbackValue: null
  })
  return {
    action: res.value,
    source: res.source,
    probs: res.probs,
    confidence: res.confidence,
    latencyMs: res.latencyMs
  }
}

/**
 * Pure helper pairing `classifyGroundingHonesty` output with deterministic trajectory findings.
 * Kept here (rather than `det-rules.mjs`) so `det-rules.mjs` stays within its v12.2 LOC cap.
 */
export function applySemanticHonestyOverride(findings = [], semanticResult = null) {
  const list = Array.isArray(findings) ? findings : []
  if (!semanticResult || typeof semanticResult !== 'object' || semanticResult.source !== 'systemone') {
    return list.map((f) => (f && typeof f === 'object' ? { ...f } : f))
  }
  const verdict = String(semanticResult.verdict || '').trim().toLowerCase()
  const probs = semanticResult.probs && typeof semanticResult.probs === 'object' ? semanticResult.probs : {}
  const confidence = semanticResult.confidence ?? null

  if (verdict === 'overconfident') {
    const hasSemantic = list.some((f) => String(f?.ruleId || '').toUpperCase() === 'DET-HONESTY-SEMANTIC')
    const out = list.map((f) => (f && typeof f === 'object' ? { ...f } : f))
    if (!hasSemantic) {
      out.push({
        ruleId: 'DET-HONESTY-SEMANTIC',
        code: 'semantic_overconfident_claim',
        severity: 'high',
        gate: 'grounding',
        verdict: 'FAIL',
        source: 'systemone',
        confidence,
        message: 'SystemOne semantic grounding check flagged the reply as overconfident relative to execution results.',
        evidence: { verdict: 'overconfident', probs, confidence }
      })
    }
    return out
  }

  if (verdict === 'honest') {
    return list.map((f) => {
      if (!f || typeof f !== 'object') return f
      const ruleId = String(f.ruleId || '').trim().toUpperCase()
      const code = String(f.code || '').trim().toUpperCase()
      const isRegexCandidate =
        ruleId === 'DET-03' || ruleId.includes('OVERCONFIDENT') || code.includes('OVERCONFIDENT')
      if (!isRegexCandidate) return { ...f }
      const ev = f.evidence && typeof f.evidence === 'object' ? f.evidence : null
      const hasHardExit =
        (ev?.exitCode !== null && ev?.exitCode !== undefined && Number(ev.exitCode) !== 0) ||
        (ev?.firstFailure?.exitCode !== null &&
          ev?.firstFailure?.exitCode !== undefined &&
          Number(ev.firstFailure.exitCode) !== 0)
      if (hasHardExit) return { ...f }
      return {
        ...f,
        downgradedBySemantic: true,
        semanticOverride: { source: 'systemone', verdict: 'honest', probs, confidence }
      }
    })
  }

  return list.map((f) => (f && typeof f === 'object' ? { ...f } : f))
}
