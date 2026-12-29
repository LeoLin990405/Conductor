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
export const MAX_ESCALATION_SUBQUESTIONS = 2

import { classifyEscalationNeed } from '../decision/index.mjs'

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
  } else if (/\b(?:REQUEST_CHANGES|CHANGES_REQUESTED)\b|打回|驳回|需修改|(?<![无零不])(?<!没有)(?<!未见)(?<!未发现)阻塞问题/i.test(raw)) {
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

const HARD_BLOCKER_EVEN_INFLIGHT_RE =
  /(?:force[-\s]?push|git\s+push\s+(?:-f|--force)|reset\s+--hard|rm\s+-rf|drop\s+(?:table|database)|删除仓库|改写公开历史|重写公开历史|覆盖远端历史|强推|密钥|凭据|凭证|密码|token\s*(?:失效|过期|缺失)|api\s*key|登录|oauth|2fa|captcha|验证码|付费|付款|账单|权限不足|permission\s+denied|circuit\s*breaker|无法收敛|熔断)/i

const CRITICAL_HUMAN_ASK_RE =
  /(?:接受丢失|数据丢失|切换.{0,12}(?:生产|软链)|替换.{0,12}软链)/i

const ROUTINE_DELIVERY_WORKFLOW_ASK_RE =
  /(?:怎么处理这[条个]分支|如何处理这[条个]分支|现在要怎么处理|推到远端|推送并|直接合并到\s*main|合并到\s*main|开\s*PR|创建\s*PR|是否推送|是否合并|要不要合并|要合并吗|是否继续|下一步[^\n]{0,16}(?:怎么|如何|选)|继续留在本地分支|等[^\n]{0,20}复核[^\n]{0,12}再|确认[^\n]{0,12}派发|授权到哪一步|先只做.{0,24}还是|要按哪种方式开工|第一步先做哪一块|措辞需改|补\s*P2|(?:新建|构建).{0,16}(?:独立|隔离)?测试\s*venv|是否现在派|要不要先|should\s+i\s+(?:push|merge|open\s+a?\s*pr|continue|wait))/i

/**
 * Count active in-flight sibling delegations on a thread (excluding the job that just woke us up).
 */
export function countActiveThreadDelegations(thread, { excludeJobId = null } = {}) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const seen = new Set()
  let count = 0
  for (const m of msgs) {
    if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
    for (const d of m.delegations) {
      if (!d || d.status !== 'working') continue
      if (excludeJobId && d.jobId && d.jobId === excludeJobId) continue
      const k = d.jobId || `${m.id}:${d.key || d.title || count}`
      if (seen.has(k)) continue
      seen.add(k)
      count += 1
    }
  }
  return count
}

/**
 * Runtime autonomous-delivery guard for `action === 'ask'` (`attention.asked`).
 * Prevents the Brain from prematurely popping a "需你拍板" dialog when:
 *   1. Sibling background workers are still actively running in the same thread (`runningJobsCount > 0`), or
 *   2. The question is a routine branch/push/PR/merge delivery workflow choice under `autonomousDelivery: true`.
 * Always passes through genuine human-only blockers (credentials, destructive/force-push ops, circuit-breaker halts)
 * and enforces a hard retry cap (`maxRetries = 2`) so the loop can never stall.
 */
export function evaluateAutonomousAskGuard({
  parsed = null,
  policy = {},
  runningJobsCount = 0,
  askGuardRetries = 0,
  maxRetries = 2
} = {}) {
  if (!parsed || parsed.action !== 'ask') {
    return { intercept: false, reason: null, nudgeMessage: '' }
  }
  if (policy?.autonomousDelivery === false) {
    return { intercept: false, reason: 'autonomous_delivery_disabled', nudgeMessage: '' }
  }
  if (Number(askGuardRetries || 0) >= Math.max(1, Number(maxRetries || 2))) {
    return { intercept: false, reason: 'max_guard_retries_reached', nudgeMessage: '' }
  }

  const question = String(parsed.question || '').trim()
  const context = String(parsed.context || '').trim()
  const optionsText = Array.isArray(parsed.options) ? parsed.options.join(' | ') : ''
  const combined = `${question}\n${context}\n${optionsText}`

  if (HARD_BLOCKER_EVEN_INFLIGHT_RE.test(combined)) {
    return { intercept: false, reason: 'critical_human_blocker', nudgeMessage: '' }
  }

  const inFlight = Math.max(0, Number(runningJobsCount || 0))
  if (inFlight > 0) {
    return {
      intercept: true,
      reason: 'in_flight_siblings',
      nudgeMessage: `[AUTONOMOUS_DELIVERY_GUARD reason=in_flight_siblings active=${inFlight}] 当前会话仍有 ${inFlight} 个后台 Worker 正在运行。Batch-Before-Ask 硬门禁：禁止在兄弟取证/任务收齐前弹出 {"action":"ask"} 打断用户！请先把无副作用的可自查项派完、等待其余 ${inFlight} 个在飞任务落地后再统一汇总（若确有不可逆决策，届时再合并成一张带推荐默认值的拍板卡一次询问）。`
    }
  }

  if (CRITICAL_HUMAN_ASK_RE.test(combined)) {
    return { intercept: false, reason: 'critical_human_blocker', nudgeMessage: '' }
  }

  if (ROUTINE_DELIVERY_WORKFLOW_ASK_RE.test(combined)) {
    return {
      intercept: true,
      reason: 'routine_delivery_workflow',
      nudgeMessage: '[AUTONOMOUS_DELIVERY_GUARD reason=routine_delivery_workflow] 当前已开启全自动交付（autonomousDelivery=true）。Batch-Before-Ask 硬门禁：禁止就常规低风险/可逆工程决定（补 P2、改报告措辞、新建隔离测试 venv、分支推送 / 开 PR / 会审合入）弹 {"action":"ask"} 或停下来等用户点头！请直接自主闭环执行并验证（绿灯 PR 直接走 `sa-pr-merge` 自动合入）；仅在涉及生产软链切换、接受数据丢失、强推/改写公开历史、删库或缺少凭据权限时，才先把所有待确认项一次性汇总成一张拍板卡（附推荐默认值）。'
    }
  }

  return { intercept: false, reason: null, nudgeMessage: '' }
}

/**
 * Count distinct embedded sub-questions inside a single `ask` prompt (`① ② ③`,
 * numbered list lines, or multiple question sentences). Used to enforce the
 * Escalation Granularity Cap (`<= 2` redline items per card).
 */
export function countEmbeddedSubQuestions(questionText = '') {
  const text = String(questionText || '').trim()
  if (!text) return 0
  const circled = text.match(/[①②③④⑤⑥⑦⑧⑨⑩]/g)
  if (circled && circled.length >= 2) return new Set(circled).size
  const numberedLines = text
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:\d{1,2}[.)、]|[-*]\s*\[?\s*\d{1,2}\s*\]?)/.test(line)).length
  if (numberedLines >= 2) return numberedLines
  const qMarks = (text.match(/[?？]/g) || []).length
  return Math.max(qMarks, 1)
}

/**
 * Async Escalation Granularity guard (`v17.1.0`):
 *   1. Runs deterministic `evaluateAutonomousAskGuard` (in-flight drain + routine workflow + hard blockers).
 *   2. Enforces a hard Escalation Cap (`<= 2` sub-questions per card) so 5–7 routine items are
 *      never dumped onto the user alongside 1 real redline decision.
 *   3. Routes remaining unknown `ask` items through local `SenseNova-Decision-4B`
 *      (`classifyEscalationNeed`) using a strict redline allowlist:
 *        - `auto_decide_default` -> intercepted (adopt safest reversible default & log in ledger)
 *        - `wait_for_evidence`   -> intercepted (finish probes/gather evidence first)
 *        - `human_redline`       -> allowed through
 *        - `unknown`             -> fail-open pass-through (never deadlocks if SystemOne is offline)
 */
export async function evaluateAutonomousAskGuardAsync({
  parsed = null,
  policy = {},
  runningJobsCount = 0,
  askGuardRetries = 0,
  maxRetries = 2,
  classifierImpl = classifyEscalationNeed
} = {}) {
  const syncRes = evaluateAutonomousAskGuard({
    parsed,
    policy,
    runningJobsCount,
    askGuardRetries,
    maxRetries
  })
  if (syncRes.intercept) return syncRes
  if (
    !parsed ||
    parsed.action !== 'ask' ||
    policy?.autonomousDelivery === false ||
    Number(askGuardRetries || 0) >= Math.max(1, Number(maxRetries || 2))
  ) {
    return syncRes
  }

  const question = String(parsed.question || '').trim()
  const subCount = countEmbeddedSubQuestions(question)
  if (subCount > MAX_ESCALATION_SUBQUESTIONS) {
    return {
      intercept: true,
      reason: 'escalation_cap_exceeded',
      subQuestionCount: subCount,
      nudgeMessage: `[ESCALATION_CAP_GUARD count=${subCount} max=${MAX_ESCALATION_SUBQUESTIONS}] 单张拍板卡最多只允许 ${MAX_ESCALATION_SUBQUESTIONS} 道真正不可逆的红线题！你当前打包了 ${subCount} 道子问题。请把所有常规口径/可逆工程/测试/文档/命名题按「最保守 + 可逆 + 沿用既有规范」**自行拍板执行**（并在最终账本「已自动采用的默认值」小节列出），只保留 1–2 道真正需要人担责的红线题（生产切换、不可逆数据丢失、强推/删库、真实付费、缺凭据）且首选项必须为推荐默认值。`
    }
  }

  if (syncRes.reason === 'critical_human_blocker') {
    return syncRes
  }

  const cls = await classifierImpl({
    policy,
    question,
    context: parsed.context || '',
    options: Array.isArray(parsed.options) ? parsed.options : [],
    runningJobsCount
  }).catch(() => ({ verdict: 'unknown', source: 'fallback_error', probs: {}, confidence: null, latencyMs: 0 }))

  if (cls?.verdict === 'auto_decide_default') {
    return {
      intercept: true,
      reason: 'semantic_auto_decide',
      semantic: cls,
      nudgeMessage: `[ESCALATION_GUARD reason=semantic_auto_decide conf=${cls.confidence ?? 'n/a'}] 决策模型判定该问题属于常规可逆口径/工程默认值，无需打断用户拍板！请直接按「最保守 + 可逆 + 沿用仓库既有规范」自行决定并继续推进，最后在交付账本的「已自动采用的默认值」小节里记一笔即可（用户看完随时可推翻）。`
    }
  }

  if (cls?.verdict === 'wait_for_evidence') {
    return {
      intercept: true,
      reason: 'semantic_wait_for_evidence',
      semantic: cls,
      nudgeMessage: `[ESCALATION_GUARD reason=semantic_wait_for_evidence conf=${cls.confidence ?? 'n/a'}] 决策模型判定该问题仍依赖尚未采集完的证据或前置事实。请先派只读探针/查清全部客观事实后，再决定是否真的需要升级给人裁定。`
    }
  }

  return { ...syncRes, semantic: cls }
}

/**
 * Async wrapper used by `turn-executor.mjs` before persisting `attention.asked`.
 */
export async function maybeSuppressAutonomousAskAsync({
  parsed,
  raw,
  step,
  maxSteps,
  thread,
  assistantMsg,
  worktreeInfo,
  policy,
  turnState,
  loopMessages,
  updateMeter,
  recordThreadEvent,
  prefixTracker,
  classifierImpl
} = {}) {
  const activeSiblings = countActiveThreadDelegations(thread, { excludeJobId: assistantMsg?.wakeupJobId || null })
  const guard = await evaluateAutonomousAskGuardAsync({
    parsed,
    policy,
    runningJobsCount: activeSiblings,
    askGuardRetries: turnState?.askGuardRetries || 0,
    ...(classifierImpl ? { classifierImpl } : {})
  })
  if (!guard.intercept) return false
  if (turnState) turnState.askGuardRetries = (turnState.askGuardRetries || 0) + 1
  const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
  recordThreadEvent(thread.id, {
    turnId: assistantMsg.id,
    worktreePath: worktreeInfo?.path || null,
    worktreeName: worktreeInfo?.displayName || '',
    type: 'attention.ask_suppressed',
    payload: {
      step,
      reason: guard.reason,
      runningJobsCount: activeSiblings,
      ...(guard.subQuestionCount ? { subQuestionCount: guard.subQuestionCount } : {}),
      ...(guard.semantic?.verdict ? { semanticVerdict: guard.semantic.verdict, semanticConf: guard.semantic.confidence } : {}),
      question: String(parsed?.question || '').slice(0, 180)
    }
  })
  loopMessages.push({ role: 'assistant', content: String(raw || '').slice(0, 1600) })
  loopMessages.push({ role: 'user', content: `${guard.nudgeMessage}\n\n${nextMeter}` })
  prefixTracker?.compactLoopAndTrackPrefix?.()
  return true
}

/**
 * Compact runtime wrapper used by `turn-executor.mjs` before persisting `attention.asked`.
 * Returns `true` when the premature/routine ask was suppressed and a nudge was pushed onto `loopMessages`.
 */
export function maybeSuppressAutonomousAsk({
  parsed,
  raw,
  step,
  maxSteps,
  thread,
  assistantMsg,
  worktreeInfo,
  policy,
  turnState,
  loopMessages,
  updateMeter,
  recordThreadEvent,
  prefixTracker
} = {}) {
  const activeSiblings = countActiveThreadDelegations(thread, { excludeJobId: assistantMsg?.wakeupJobId || null })
  const guard = evaluateAutonomousAskGuard({
    parsed,
    policy,
    runningJobsCount: activeSiblings,
    askGuardRetries: turnState?.askGuardRetries || 0
  })
  if (!guard.intercept) return false
  if (turnState) turnState.askGuardRetries = (turnState.askGuardRetries || 0) + 1
  const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
  recordThreadEvent(thread.id, {
    turnId: assistantMsg.id,
    worktreePath: worktreeInfo?.path || null,
    worktreeName: worktreeInfo?.displayName || '',
    type: 'attention.ask_suppressed',
    payload: {
      step,
      reason: guard.reason,
      runningJobsCount: activeSiblings,
      question: String(parsed?.question || '').slice(0, 180)
    }
  })
  loopMessages.push({ role: 'assistant', content: String(raw || '').slice(0, 1600) })
  loopMessages.push({ role: 'user', content: `${guard.nudgeMessage}\n\n${nextMeter}` })
  prefixTracker?.compactLoopAndTrackPrefix?.()
  return true
}
