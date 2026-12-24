/**
 * Pure presentation logic for `DispatchApprovalCard` (`AttentionCard.tsx`).
 * Kept as dependency-free ESM so both esbuild (UI bundle) and Node `node:test` can verify exact
 * banner, badge, and dual-trigger (`guardTriggered && destructiveTriggered`) rendering semantics.
 */

export function resolveDispatchApprovalPresentation(approval = {}) {
  const settled = Boolean(
    approval?.resolvedAt || approval?.decision || (approval?.status && approval.status !== 'pending')
  )
  const guardTriggered = Boolean(approval?.guardTriggered)
  const readOnlyTriggered = Boolean(approval?.readOnlyTriggered)
  const destructiveTriggered = Boolean(approval?.destructiveTriggered)
  const destructiveReason = String(approval?.destructiveReason || '').trim()
  const hasRealGuardBlock = (Array.isArray(approval?.items) ? approval.items : []).some((it) =>
    Boolean(it?.guardVerdict?.shouldBlock)
  )
  const readOnlyOnly = readOnlyTriggered && !hasRealGuardBlock && !destructiveTriggered

  let pillTone = 'tone-warn'
  let pillText = '派前配队确认'
  let subtitle = '可微调 Agent、模型、思考强度与上下文窗口后再放行'

  if (settled) {
    pillTone = 'tone-ok'
    pillText = approval?.decision === 'rejected' ? '已取消派发' : '已确认派发'
  } else if (guardTriggered && destructiveTriggered) {
    pillTone = 'tone-danger'
    pillText = '执行防护拦停 · 高危命令二次确认'
  } else if (readOnlyOnly) {
    pillTone = 'tone-warn'
    pillText = '只读约束确认'
  } else if (guardTriggered) {
    pillTone = 'tone-danger'
    pillText = '执行防护拦停 · 需人工确认'
  } else if (destructiveTriggered) {
    pillTone = 'tone-danger'
    pillText = '高危命令二次确认'
  }

  if (guardTriggered && destructiveTriggered) {
    subtitle = `SystemOne 执行防护检测到约束冲突；同时${
      destructiveReason || '检测到潜在高危命令（强推 / 删除）'
    }，请复核后再放行`
  } else if (readOnlyOnly) {
    subtitle = '本对话此前设定过只读约束；确认派发后将自动解除该只读约束，后续同对话改码不再重复弹窗'
  } else if (guardTriggered) {
    subtitle = 'SystemOne 执行防护检测到潜在约束冲突或不确定风险，请复核后再放行'
  } else if (destructiveTriggered) {
    subtitle = destructiveReason || '检测到潜在高危命令（强推 / 删除），请复核后再放行'
  }

  return {
    settled,
    pillTone,
    pillText,
    subtitle,
    guardTriggered,
    destructiveTriggered
  }
}

/**
 * Only show per-item execution guard banners when the guard is actually enforcing/blocking.
 * Shadow-mode verdicts (`mode === 'shadow'`, `shouldBlock === false`) are recorded in `events.jsonl`
 * telemetry only and must NEVER render a misleading `FAIL` block banner on confirmation cards.
 */
export function shouldRenderItemGuardBanner(guardVerdict) {
  if (!guardVerdict || typeof guardVerdict !== 'object') return false
  if (guardVerdict.status === 'PASS' || guardVerdict.status === 'SKIPPED') return false
  return Boolean(guardVerdict.shouldBlock || guardVerdict.mode === 'enforce')
}
