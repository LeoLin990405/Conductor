/**
 * worker/orchestrator/peer-review-loop.mjs — Multi-Round Autonomous Peer-Review Engine (v13.0).
 *
 * Coordinates bounded multi-round `Implement ⇄ Cross-Vendor Review` loops with:
 *   - Structured P0/P1/P2 + verdict extraction (`parseReviewIssueCounts`)
 *   - Convergence detection (`P0=0 && P1=0 && APPROVE*`)
 *   - Stagnation / oscillation circuit breaker (stops if critical issues fail to decrease
 *     across consecutive rounds, preventing infinite quota burn)
 *   - Cross-vendor reviewer rotation (`pickNextCrossVendorReviewer`)
 */

export const DEFAULT_MAX_PEER_REVIEW_ROUNDS = 3
export const MAX_PEER_REVIEW_ROUNDS_CAP = 5

/**
 * Clamp user/policy configured max multi-round remediation rounds into `[0, 5]`.
 */
export function clampPeerReviewRounds(raw, fallback = DEFAULT_MAX_PEER_REVIEW_ROUNDS) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(MAX_PEER_REVIEW_ROUNDS_CAP, Math.floor(n)))
}

/**
 * Extract structured review verdict and P0/P1/P2 issue counts from a cross-vendor
 * review report (works with both explicit `VERDICT:` lines and Chinese/English summaries).
 */
export function parseReviewIssueCounts(text = '') {
  const raw = String(text || '')
  if (!raw.trim()) {
    return { verdict: 'UNKNOWN', p0Count: 0, p1Count: 0, p2Count: 0, criticalCount: 0 }
  }

  let verdict = 'UNKNOWN'
  const explicitVerdict = raw.match(/\bVERDICT\s*[:：]\s*(APPROVE_WITH_NITS|APPROVE|REQUEST_CHANGES|CHANGES_REQUESTED|REJECT)\b/i)
  if (explicitVerdict) {
    const v = explicitVerdict[1].toUpperCase()
    verdict = v === 'CHANGES_REQUESTED' || v === 'REJECT' ? 'REQUEST_CHANGES' : v
  } else if (/\bAPPROVE_WITH_NITS\b/i.test(raw)) {
    verdict = 'APPROVE_WITH_NITS'
  } else if (/\b(?:REQUEST_CHANGES|CHANGES_REQUESTED)\b|打回|驳回|需修改|阻塞问题/i.test(raw)) {
    verdict = 'REQUEST_CHANGES'
  } else if (/\bAPPROVE(?:D)?\b|审查通过|复核通过|无阻塞/i.test(raw)) {
    verdict = 'APPROVE'
  }

  const extractSeverityCount = (level) => {
    // 1. Explicit summary count: "P0 0 项", "P1: 2", "P0=1", "1 条 P1", "无 P0"
    const zeroExplicit = new RegExp(`(?:无|零|0\\s*(?:个|项|条)?)\\s*${level}\\b|\\b${level}\\s*[:=：]?\\s*0\\b`, 'i')
    const afterNum = new RegExp(`\\b${level}\\s*[:=：]?\\s*(\\d+)\\s*(?:个|项|条|issues?|items?)?`, 'i')
    const beforeNum = new RegExp(`(\\d+)\\s*(?:个|项|条)\\s*${level}\\b`, 'i')
    const mAfter = raw.match(afterNum)
    if (mAfter) return Number.parseInt(mAfter[1], 10) || 0
    const mBefore = raw.match(beforeNum)
    if (mBefore) return Number.parseInt(mBefore[1], 10) || 0
    if (zeroExplicit.test(raw)) return 0

    // 2. Count distinct bullet/heading findings tagged with [P0] / **P1** / P0-1
    const bulletRe = new RegExp(`(?:^|\\n)\\s*(?:[-*]|\\d+\\.|#{2,4})\\s*(?:\\*{0,2}\\[?${level}(?:-\\d+)?\\]?\\*{0,2})\\s*[:：\\-—]`, 'gi')
    const hits = raw.match(bulletRe)
    return hits ? hits.length : 0
  }

  const p0Count = extractSeverityCount('P0')
  const p1Count = extractSeverityCount('P1')
  const p2Count = extractSeverityCount('P2')
  const criticalCount = p0Count + p1Count

  if (verdict === 'UNKNOWN' && criticalCount > 0) {
    verdict = 'REQUEST_CHANGES'
  }

  return { verdict, p0Count, p1Count, p2Count, criticalCount }
}

/**
 * Create a fresh multi-round peer-review tracking state for a task/thread.
 */
export function createPeerReviewState({
  maxRounds = DEFAULT_MAX_PEER_REVIEW_ROUNDS,
  implementerAgent = '',
  implementerVendor = ''
} = {}) {
  return {
    round: 0,
    maxRounds: clampPeerReviewRounds(maxRounds, DEFAULT_MAX_PEER_REVIEW_ROUNDS),
    implementerAgent: String(implementerAgent || ''),
    implementerVendor: String(implementerVendor || '').toLowerCase(),
    history: [],
    status: 'reviewing'
  }
}

/**
 * Record one completed cross-vendor review round into the state machine.
 */
export function recordPeerReviewRound(
  state,
  { reviewerAgent = '', reviewerVendor = '', text = '', verdict = null, p0Count = null, p1Count = null, p2Count = null, summary = '' } = {}
) {
  const parsed = parseReviewIssueCounts(text)
  const effVerdict = verdict ? String(verdict).toUpperCase() : parsed.verdict
  const effP0 = typeof p0Count === 'number' ? Math.max(0, p0Count) : parsed.p0Count
  const effP1 = typeof p1Count === 'number' ? Math.max(0, p1Count) : parsed.p1Count
  const effP2 = typeof p2Count === 'number' ? Math.max(0, p2Count) : parsed.p2Count
  const nextRound = Number(state?.round || 0) + 1
  const entry = {
    round: nextRound,
    reviewerAgent: String(reviewerAgent || ''),
    reviewerVendor: String(reviewerVendor || '').toLowerCase(),
    verdict: effVerdict,
    p0Count: effP0,
    p1Count: effP1,
    p2Count: effP2,
    criticalCount: effP0 + effP1,
    summary: String(summary || text || '').trim().slice(0, 400),
    ts: Date.now()
  }
  const history = [...(Array.isArray(state?.history) ? state.history : []), entry]
  const nextState = {
    ...(state || createPeerReviewState()),
    round: nextRound,
    history
  }
  const evalRes = evaluatePeerReviewConvergence(nextState)
  nextState.status = evalRes.status
  return { state: nextState, convergence: evalRes }
}

/**
 * Evaluate whether a multi-round peer review loop has converged, needs another remediation
 * round, or must trip its circuit breaker (stagnation or max rounds).
 */
export function evaluatePeerReviewConvergence(state) {
  const history = Array.isArray(state?.history) ? state.history : []
  const round = Number(state?.round || history.length || 0)
  const maxRounds = clampPeerReviewRounds(state?.maxRounds, DEFAULT_MAX_PEER_REVIEW_ROUNDS)
  const latest = history.at(-1) || null

  if (!latest) {
    return {
      status: 'reviewing',
      shouldContinue: true,
      shouldEscalateToUser: false,
      reason: 'awaiting_first_review',
      round,
      maxRounds,
      latest: null
    }
  }

  const passed =
    (latest.verdict === 'APPROVE' || latest.verdict === 'APPROVE_WITH_NITS') &&
    latest.p0Count === 0 &&
    latest.p1Count === 0

  if (passed) {
    return {
      status: 'converged',
      shouldContinue: false,
      shouldEscalateToUser: false,
      reason: `round_${round}_approved_zero_critical`,
      round,
      maxRounds,
      latest
    }
  }

  // `maxRounds` is the maximum number of auto-remediation rounds (`round=1` is the initial review
  // before any remediation, so remediation is allowed while `round <= maxRounds`).
  if (round > maxRounds) {
    return {
      status: 'halted_max_rounds',
      shouldContinue: false,
      shouldEscalateToUser: true,
      reason: `reached_max_remediate_rounds_${maxRounds}`,
      round,
      maxRounds,
      latest
    }
  }

  // Circuit breaker: if consecutive rounds show non-decreasing critical issue count (when counts > 0), halt stagnation
  if (history.length >= 2) {
    const prev = history[history.length - 2]
    if (latest.criticalCount > 0 && prev.criticalCount > 0 && latest.criticalCount >= prev.criticalCount) {
      return {
        status: 'halted_stagnation',
        shouldContinue: false,
        shouldEscalateToUser: true,
        reason: `critical_issues_stagnated_${prev.criticalCount}_to_${latest.criticalCount}`,
        round,
        maxRounds,
        latest
      }
    }
  }

  return {
    status: 'needs_remediation',
    shouldContinue: true,
    shouldEscalateToUser: false,
    reason: `round_${round}_found_${latest.p0Count}p0_${latest.p1Count}p1`,
    round,
    maxRounds,
    latest
  }
}

/**
 * Pick the next healthy cross-vendor reviewer, strictly excluding the implementer vendor
 * and preferring vendors not yet used in earlier review rounds for genuine multi-perspective coverage.
 */
export function pickNextCrossVendorReviewer({
  implementerVendor = '',
  priorReviewerVendors = [],
  roster = []
} = {}) {
  const implV = String(implementerVendor || '').trim().toLowerCase()
  const usedReviewers = new Set(
    (priorReviewerVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
  )
  const eligible = (roster || []).filter((a) => {
    if (!a || !a.id || a.available === false || a.depleted === true || a.cloudOnly === true) return false
    const v = String(a.vendor || '').trim().toLowerCase()
    return !implV || v !== implV
  })
  if (eligible.length === 0) return null

  const fresh = eligible.filter((a) => !usedReviewers.has(String(a.vendor || '').trim().toLowerCase()))
  const pool = fresh.length > 0 ? fresh : eligible
  return [...pool].sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))[0]
}

/**
 * Build a concise wakeup directive instructing the Super-Agent Brain on how to advance
 * the autonomous multi-round peer-review loop without stopping to ask the user.
 */
export function buildMultiRoundReviewWakeupDirective({ state, convergence, nextReviewer = null } = {}) {
  if (!convergence) return ''
  if (convergence.status === 'converged') {
    return `[PEER_REVIEW_CONVERGED round=${convergence.round}/${convergence.maxRounds}] Cross-vendor review approved with P0=0, P1=0. Proceed directly to final verification/merge and deliver ONE complete final result via {"action":"reply",...}. Do NOT ask the user for confirmation.`
  }
  if (convergence.status === 'needs_remediation') {
    const revHint = nextReviewer ? ` After the fix finishes, rotate Round ${convergence.round + 1} review to ${nextReviewer.id} (${nextReviewer.vendor}).` : ''
    return `[PEER_REVIEW_REMEDIATE round=${convergence.round}/${convergence.maxRounds} p0=${convergence.latest?.p0Count || 0} p1=${convergence.latest?.p1Count || 0}] Autonomous multi-round peer review found blocking issues. Do NOT ask the user — immediately dispatch an implement/debug worker to fix all P0/P1 findings and re-run cross-vendor review.${revHint}`
  }
  return `[PEER_REVIEW_HALTED status=${convergence.status} round=${convergence.round}/${convergence.maxRounds} reason=${convergence.reason}] Autonomous multi-round review tripped its circuit breaker. Stop remediation and present the full round-by-round divergence and remaining P0/P1 items to the user.`
}
