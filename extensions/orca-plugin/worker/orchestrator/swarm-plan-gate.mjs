/**
 * worker/orchestrator/swarm-plan-gate.mjs — Hybrid Plan-First Swarm Gate (v19.7.0)
 *
 * Implements the Claude Plan-First × AGY Swarm Card Concurrency gate:
 *   - `normalizeSwarmPlanConfirmPolicy(raw)` -> `'smart' | 'always' | 'auto'` (default `'smart'`)
 *   - `shouldHoldPlanForConfirmation(normalizedPlan, { policy })`:
 *       - `'auto'`   : never hold
 *       - `'always'` : always hold before Wave 1 dispatch
 *       - `'smart'`  : hold when Wave 1 has >= 3 workers, total waves >= 2, or any mutating
 *                      worker owns a high-risk path (`migrations/`, `.github/`, `deploy/`, etc.)
 *   - `buildSwarmPlanCardPayload(...)`: secret-free, UI-ready snapshot attached to `thread.pendingSwarmPlan`
 *   - `validatePlanConfirmationToken(...)`: strict `planId` + `planSha256` freshness check
 *
 * Leaf module in `worker/orchestrator/` (zero local imports, zero cycles per `INV-SDD-3`).
 */

export const SWARM_PLAN_CONFIRM_POLICIES = Object.freeze(['smart', 'always', 'auto'])

const HIGH_RISK_PATH_RE =
  /(?:^|\/)(?:migrations?|\.github|deploy|systemd|launchd|scripts\/.*sync|prod|production|auth|security)(?:\/|$|\.)|(?:^|\/)(?:orca-plugin\.json|package\.json|\.env|.*secret.*)$/i

export function normalizeSwarmPlanConfirmPolicy(raw) {
  const val = String(raw || '').trim().toLowerCase()
  if (val === 'always' || val === 'auto' || val === 'smart') return val
  return 'smart'
}

export function detectHighRiskPaths(normalizedPlan) {
  const hits = new Set()
  const waves = Array.isArray(normalizedPlan?.waves) ? normalizedPlan.waves : []
  for (const w of waves) {
    for (const wk of Array.isArray(w?.workers) ? w.workers : []) {
      if (wk?.mode !== 'build') continue
      for (const p of Array.isArray(wk?.ownedPaths) ? wk.ownedPaths : []) {
        const clean = String(p || '').trim()
        if (clean && HIGH_RISK_PATH_RE.test(clean)) hits.add(clean)
      }
    }
  }
  return Array.from(hits)
}

export function shouldHoldPlanForConfirmation(normalizedPlan, { policy = 'smart' } = {}) {
  const mode = normalizeSwarmPlanConfirmPolicy(policy)
  if (mode === 'auto') return { hold: false, reason: 'policy_auto', highRiskPaths: [] }
  const waves = Array.isArray(normalizedPlan?.waves) ? normalizedPlan.waves : []
  const highRiskPaths = detectHighRiskPaths(normalizedPlan)
  if (mode === 'always') return { hold: true, reason: 'policy_always', highRiskPaths }

  const wave0Workers = Array.isArray(waves[0]?.workers) ? waves[0].workers.length : 0
  if (highRiskPaths.length > 0) {
    return { hold: true, reason: `high_risk_paths:${highRiskPaths.slice(0, 2).join(',')}`, highRiskPaths }
  }
  if (waves.length >= 2) {
    return { hold: true, reason: `multi_wave:${waves.length}`, highRiskPaths: [] }
  }
  if (wave0Workers >= 3) {
    return { hold: true, reason: `parallel_swarm:${wave0Workers}`, highRiskPaths: [] }
  }
  return { hold: false, reason: 'smart_low_risk_auto', highRiskPaths: [] }
}

export function formatHoldReasonLabel(reason = '') {
  const r = String(reason || '')
  if (r === 'policy_always') return '策略要求每次规划先确认'
  if (r === 'systemone:hold_for_confirm') return '本地决策模型判定需确认'
  if (r.startsWith('high_risk_paths:')) return `含高风险路径：${r.slice('high_risk_paths:'.length)}`
  if (r.startsWith('multi_wave:')) return `多波次编排（${r.slice('multi_wave:'.length)} 波）`
  if (r.startsWith('parallel_swarm:')) return `并发蜂群（${r.slice('parallel_swarm:'.length)} 张卡片）`
  return '执行前确认计划'
}

export function buildSwarmPlanCardPayload({
  session,
  normalizedPlan,
  planSha256,
  holdReason = 'smart',
  now = Date.now()
} = {}) {
  const rawWaves = Array.isArray(normalizedPlan?.waves) ? normalizedPlan.waves : []
  const waves = rawWaves.map((w, idx) => {
    const rawWorkers = Array.isArray(w?.workers) ? w.workers : []
    const buildCount = rawWorkers.filter((wk) => wk?.mode === 'build').length
    return {
      index: idx,
      id: w?.id || `wave_${idx + 1}`,
      label: String(w?.label || `Wave ${idx + 1}`).slice(0, 80),
      wakeupPolicy: w?.wakeupPolicy === 'each' ? 'each' : 'barrier',
      advanceMode: idx === 0 ? 'auto' : w?.advanceMode === 'auto' ? 'auto' : 'brain',
      workers: rawWorkers.map((wk, wIdx) => ({
        id: String(wk?.id || `w${idx + 1}_${wIdx + 1}`),
        label: String(wk?.label || wk?.role || 'slice').slice(0, 80),
        role: String(wk?.role || 'implement'),
        mode: wk?.mode === 'build' ? 'build' : 'plan',
        effort: String(wk?.effort || 'high'),
        agent: String(wk?.agent || 'auto'),
        ownedPaths: Array.isArray(wk?.ownedPaths) ? wk.ownedPaths.slice(0, 8) : [],
        worktreeIso: wk?.mode === 'build' && buildCount > 1
      }))
    }
  })
  const totalWorkers = waves.reduce((sum, w) => sum + w.workers.length, 0)
  return {
    planId: String(session?.planId || normalizedPlan?.planId || ''),
    planSha256: String(planSha256 || session?.planSha256 || ''),
    title: String(normalizedPlan?.title || session?.title || '蜂群执行计划').slice(0, 120),
    goal: String(session?.goal || normalizedPlan?.goal || '').slice(0, 400),
    status: 'awaiting_confirm',
    holdReason: String(holdReason || 'smart'),
    holdReasonLabel: formatHoldReasonLabel(holdReason),
    plannerVendor: session?.plannerVendor || null,
    planReview: session?.planReview !== false,
    pipelineId: null,
    waves,
    totalWorkers,
    feedback: null,
    createdAt: now,
    updatedAt: now
  }
}

export function validatePlanConfirmationToken(pendingCard, { planId = '', planSha256 = '' } = {}) {
  if (!pendingCard || pendingCard.status !== 'awaiting_confirm') {
    return { ok: false, error: '当前没有待确认的蜂群计划' }
  }
  if (!planId || String(pendingCard.planId) !== String(planId)) {
    return { ok: false, error: '计划 ID 已过期或不匹配，请刷新后重试' }
  }
  if (!planSha256 || String(pendingCard.planSha256) !== String(planSha256)) {
    return { ok: false, error: '计划内容已变更（sha256 不匹配），请基于最新计划确认' }
  }
  return { ok: true }
}

/**
 * Factory keeping `supervisor-chat.mjs <= 1400` lines while handling `approve` / `revise` / `cancel`.
 */
export function createSwarmPlanConfirmer(deps) {
  return async function confirmSwarmPlan({ threadId, planId, planSha256, decision = 'approve', feedback = '' } = {}) {
    const threads = deps.getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    if (!th) return { ok: false, error: '未找到目标对话' }
    const card = th.pendingSwarmPlan
    const tokenCheck = validatePlanConfirmationToken(card, { planId, planSha256 })
    if (!tokenCheck.ok) return { ok: false, error: tokenCheck.error }

    const action = String(decision || 'approve').trim().toLowerCase()
    const now = Date.now()
    const wtInfo = { path: th.worktreePath || null, displayName: th.worktreeName || '', selector: th.worktreeSelector || null }

    if (action === 'cancel') {
      card.status = 'cancelled'
      card.updatedAt = now
      if (th.activePlanSession?.planId === card.planId) {
        th.activePlanSession.status = 'cancelled'
        th.activePlanSession.updatedAt = now
      }
      deps.recordThreadEvent(th.id, { turnId: null, worktreePath: wtInfo.path, worktreeName: wtInfo.displayName, type: 'plan.cancelled', payload: { planId: card.planId, planSha256: card.planSha256 } })
      th.updatedAt = now
      deps.persistAndNotify()
      return { ok: true, decision: 'cancel', threadId: th.id, snapshot: deps.getSnapshot(th.id) }
    }

    if (action === 'revise') {
      const note = String(feedback || '').trim().slice(0, 1200)
      if (!note) return { ok: false, error: '请填写需要调整计划的具体说明' }
      card.status = 'revised'
      card.feedback = note
      card.updatedAt = now
      const session = th.activePlanSession
      if (session) { session.phase = 'authoring'; session.status = 'active'; session.updatedAt = now }
      const reviseBrief = deps.buildPlannerWorkerBrief({ planId: card.planId, goal: card.goal, title: card.title, constraints: session?.constraints || [], worktreePath: wtInfo.path || '', reviewerFeedback: `用户要求调整计划：\n${note}` })
      th.updatedAt = now
      deps.persistAndNotify()
      void deps.sendMessage({ threadId: th.id, text: `按用户意见修订蜂群执行计划（${card.planId}）：\n${reviseBrief}`, worktreeSelector: th.worktreeSelector, targetHost: th.targetHost, brainId: th.brainId })
      return { ok: true, decision: 'revise', threadId: th.id, snapshot: deps.getSnapshot(th.id) }
    }

    if (action !== 'approve') return { ok: false, error: `不支持的计划决策：${action}` }
    const session = th.activePlanSession
    if (!session || session.planId !== card.planId || !session.normalizedPlan) return { ok: false, error: '执行计划会话已失效，请重新规划' }

    const compileRes = await deps.handlePlannerJobCompletion({
      liveThread: th,
      job: { id: session.activeJobId || `confirm_${card.planId}`, turnId: null, planConfirmedByUser: true },
      res: { ok: true },
      outputText: '',
      worktreeInfo: wtInfo,
      brain: deps.pickBrain(th.brainId),
      hostId: th.targetHost || null,
      scratchDir: session.planJsonPath ? deps.dirname(session.planJsonPath) : '',
      dispatchAutoWaveFn: deps.getDispatchAutoWave(),
      activeAborts: deps.activeAborts,
      setThreads: deps.setThreads,
      getThreads: deps.getThreads,
      recordThreadEvent: deps.recordThreadEvent,
      persistAndNotify: deps.persistAndNotify,
      skipConfirmGate: true,
      now
    })
    return {
      ok: Boolean(compileRes?.handled),
      decision: 'approve',
      action: compileRes?.action || 'unknown',
      pipelineId: compileRes?.pipelineId || th.pendingSwarmPlan?.pipelineId || null,
      threadId: th.id,
      snapshot: deps.getSnapshot(th.id)
    }
  }
}
