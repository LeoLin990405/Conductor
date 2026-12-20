/**
 * worker/orchestrator/handoff-summary.mjs — Hidden Cross-Worker Handoff Summary (Conductor v10.5)
 *
 * Inspired by Mind Lab's `Mixture-of-LoRA-Harness` (`Route -> Answer -> Hidden Summary`):
 *   - After a worker finishes a step, builds a compact, zero-secret structured handoff record
 *     stored internally on `thread.hiddenHandoffs` (never echoed verbatim as user-facing prose).
 *   - Injects the hidden handoff ONLY when transitioning across phases (`implement -> review`,
 *     `debug -> implement`) OR switching across models/failover (`prev.agentId !== nextAgentId`),
 *     leaving same-model continuation prompts untouched to maximize KV / Prompt Cache reuse.
 */

const MAX_HIDDEN_HANDOFFS = 6
const MAX_CHANGED_FILES = 12
const MAX_RISKS = 3

// Conservative secret redactor so hidden handoffs never propagate credentials across vendors
const SECRET_PATTERNS = [
  /\b(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[^\s'",;]{8,}['"]?/gi
]

export function redactHandoffText(raw, maxLen = 220) {
  let txt = String(raw || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!txt) return ''
  for (const re of SECRET_PATTERNS) {
    txt = txt.replace(re, '[REDACTED]')
  }
  return txt.slice(0, maxLen)
}

/**
 * Build a compact, zero-secret hidden handoff record from a completed worker execution.
 */
export function buildHiddenWorkerHandoff({
  role = 'implement',
  agentId = '',
  model = '',
  effort = 'auto',
  goal = '',
  changedFiles = [],
  verificationReceipt = null,
  testsPassed = false,
  reviewVerdict = '',
  openRisks = [],
  summary = '',
  ts = Date.now()
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const cleanAgent = String(agentId || '').trim()
  const cleanEffort = String(effort || 'auto').trim().toLowerCase()
  const cleanFiles = Array.isArray(changedFiles)
    ? Array.from(
        new Set(
          changedFiles
            .map((f) => (typeof f === 'string' ? f : f?.path ? `${f.status || 'M'}:${f.path}` : ''))
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ).slice(0, MAX_CHANGED_FILES)
    : []

  const cleanRisks = Array.isArray(openRisks)
    ? openRisks
        .map((r) => redactHandoffText(r, 140))
        .filter(Boolean)
        .slice(0, MAX_RISKS)
    : []

  let verifiedStatus = 'unverified'
  let receiptSha = ''
  if (verificationReceipt?.verdict) {
    verifiedStatus = `sa-verify:${String(verificationReceipt.verdict).toUpperCase()}`
    receiptSha = String(verificationReceipt.receiptSha256 || '').slice(0, 16)
  } else if (String(reviewVerdict || '').trim()) {
    verifiedStatus = `review:${String(reviewVerdict).trim().toLowerCase()}`
  } else if (testsPassed) {
    verifiedStatus = 'tests_passed'
  }

  return {
    role: cleanRole,
    agentId: cleanAgent,
    model: redactHandoffText(model, 64),
    effort: cleanEffort,
    armKey: cleanAgent ? `${cleanAgent}@${cleanEffort}` : '',
    goal: redactHandoffText(goal, 160),
    changedFiles: cleanFiles,
    verifiedStatus,
    receiptSha,
    openRisks: cleanRisks,
    summary: redactHandoffText(summary, 240),
    hidden: true,
    ts
  }
}

/**
 * Append a hidden handoff record onto `thread.hiddenHandoffs` (ring buffer capped at 6).
 */
export function recordHiddenWorkerHandoff(thread, handoff) {
  if (!thread || typeof thread !== 'object' || !handoff || typeof handoff !== 'object') return null
  if (!Array.isArray(thread.hiddenHandoffs)) {
    thread.hiddenHandoffs = []
  }
  thread.hiddenHandoffs.push(handoff)
  if (thread.hiddenHandoffs.length > MAX_HIDDEN_HANDOFFS) {
    thread.hiddenHandoffs = thread.hiddenHandoffs.slice(-MAX_HIDDEN_HANDOFFS)
  }
  return handoff
}

/**
 * Format a compact hidden handoff block ONLY when transitioning across phases or across models
 * (e.g. `implement (codex) -> review (claude)` or failover `glm-53 -> step-5`).
 *
 * Returns `{ injected: boolean, reason: string, block: string, sourceCount: number }`.
 * When staying on the same `(agentId, role)`, returns `injected: false` so the native
 * prompt prefix stays byte-identical for KV / Prompt Cache reuse.
 */
export function formatHiddenHandoffBlock(
  thread,
  { nextRole = 'implement', nextAgentId = '', maxItems = 3, maxChars = 1100, force = false } = {}
) {
  const list = Array.isArray(thread?.hiddenHandoffs) ? thread.hiddenHandoffs : []
  if (list.length === 0) {
    return { injected: false, reason: 'no_prior_handoffs', block: '', sourceCount: 0 }
  }
  const latest = list.at(-1)
  const cleanNextRole = String(nextRole || 'implement').trim().toLowerCase()
  const cleanNextAgent = String(nextAgentId || '').trim().toLowerCase()
  const prevRole = String(latest?.role || '').trim().toLowerCase()
  const prevAgent = String(latest?.agentId || '').trim().toLowerCase()

  const isPhaseTransition = Boolean(prevRole && cleanNextRole && prevRole !== cleanNextRole)
  const isModelSwitch = Boolean(prevAgent && cleanNextAgent && prevAgent !== cleanNextAgent)

  if (!force && !isPhaseTransition && !isModelSwitch) {
    return { injected: false, reason: 'same_worker_preserve_prefix_cache', block: '', sourceCount: 0 }
  }

  const picked = list.slice(-Math.max(1, Math.min(MAX_HIDDEN_HANDOFFS, Number(maxItems || 3))))
  const lines = ['[Hidden Cross-Worker Handoff — internal context, do not repeat verbatim]']
  for (const h of picked) {
    const head = `- ${h.role || 'worker'} (${h.armKey || h.agentId || 'unknown'}) [${h.verifiedStatus || 'unverified'}${h.receiptSha ? ` #${h.receiptSha}` : ''}]`
    const parts = [head]
    if (h.goal) parts.push(`  goal: ${h.goal}`)
    if (h.changedFiles?.length) parts.push(`  files: ${h.changedFiles.slice(0, 8).join(', ')}`)
    if (h.summary) parts.push(`  result: ${h.summary}`)
    if (h.openRisks?.length) parts.push(`  risks: ${h.openRisks.join(' ; ')}`)
    lines.push(parts.join('\n'))
  }

  const block = lines.join('\n').slice(0, Math.max(200, Number(maxChars || 1100)))
  const reason = isPhaseTransition && isModelSwitch
    ? 'phase_and_model_transition'
    : isPhaseTransition
      ? 'phase_transition'
      : isModelSwitch
        ? 'model_failover_switch'
        : 'forced'

  return {
    injected: true,
    reason,
    block,
    sourceCount: picked.length
  }
}
