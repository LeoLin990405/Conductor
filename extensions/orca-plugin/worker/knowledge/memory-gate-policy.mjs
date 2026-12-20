/**
 * worker/knowledge/memory-gate-policy.mjs — Delayed Memory Read Gate (Conductor v10.5)
 *
 * Inspired by Mind Lab's `sigma-mem-harness`:
 *   - Keep recent turns in the native context window with zero heavy memory-read overhead
 *     until either context compaction occurs, the user explicitly references prior history/policy,
 *     or a cross-session resume begins.
 *   - After the first compaction (or high context pressure), automatically escalate recall to
 *     `deep` (`balanced`/`accurate` + 1-hop SAG) so compacted facts are recovered cleanly.
 *   - Preserves backwards-compatible `always` mode when a caller or legacy test expects
 *     unconditional Turn-1 recall.
 */

export const VALID_MEMORY_GATE_MODES = Object.freeze(['delayed', 'always', 'off'])
export const DEFAULT_COMPACT_TRIGGER_CHARS = 12000

const EXPLICIT_MEMORY_CUE_RE =
  /(?:上次|之前|此前|历史|以前|记忆|记住|回忆|延续|接续|约定|规范|偏好|决策记录|memfw|handoff|recall|remember|convention|previous\s+session|last\s+time)/i

/**
 * Normalize per-domain / policy `memoryGate` configuration.
 */
export function sanitizeMemoryGateConfig(raw) {
  if (typeof raw === 'string') {
    const m = raw.trim().toLowerCase()
    return VALID_MEMORY_GATE_MODES.includes(m)
      ? { mode: m, compactTriggerChars: DEFAULT_COMPACT_TRIGGER_CHARS }
      : { mode: 'always', compactTriggerChars: DEFAULT_COMPACT_TRIGGER_CHARS }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: 'always', compactTriggerChars: DEFAULT_COMPACT_TRIGGER_CHARS }
  }
  const m = String(raw.mode || 'always').trim().toLowerCase()
  const mode = VALID_MEMORY_GATE_MODES.includes(m) ? m : 'always'
  const rawChars = Number(raw.compactTriggerChars)
  const compactTriggerChars = Number.isFinite(rawChars)
    ? Math.max(2000, Math.min(200000, Math.round(rawChars)))
    : DEFAULT_COMPACT_TRIGGER_CHARS
  return { mode, compactTriggerChars }
}

/**
 * Record a context compaction event onto `thread.memoryGateState` so subsequent turns
 * know that native KV history has been compacted and deep memory recall should engage.
 */
export function recordCompactionEvent(thread, { droppedMessages = 0, compactedChars = 0, now = Date.now() } = {}) {
  if (!thread || typeof thread !== 'object') return null
  const prev = thread.memoryGateState && typeof thread.memoryGateState === 'object' ? thread.memoryGateState : {}
  const next = {
    compactionCount: Number(prev.compactionCount || 0) + 1,
    totalDroppedMessages: Number(prev.totalDroppedMessages || 0) + Math.max(0, Number(droppedMessages || 0)),
    lastCompactedChars: Math.max(0, Number(compactedChars || 0)),
    lastCompactedAt: now
  }
  thread.memoryGateState = next
  return next
}

/**
 * Decide whether and how deeply to query `memfw` on the current turn.
 *
 * Returns:
 *   {
 *     shouldRecall: boolean,
 *     level: 'skip' | 'fast' | 'deep',
 *     tier: 'fast' | 'balanced' | 'accurate' | null,
 *     limit: number,
 *     hydrateTop: number,
 *     enableSag: boolean,
 *     reason: string,
 *     compactionCount: number
 *   }
 */
export function decideMemoryRecallPlan({
  thread = null,
  userText = '',
  turnIndex = null,
  contextChars = null,
  compactionCount = null,
  isAsyncWakeup = false,
  isResumedSession = false,
  memoryGate = null
} = {}) {
  const cfg = sanitizeMemoryGateConfig(memoryGate)
  const effectiveCompactions = Number(
    compactionCount !== null && compactionCount !== undefined
      ? compactionCount
      : thread?.memoryGateState?.compactionCount || 0
  )

  if (cfg.mode === 'off') {
    return {
      shouldRecall: false,
      level: 'skip',
      tier: null,
      limit: 0,
      hydrateTop: 0,
      enableSag: false,
      reason: 'memory_gate_off',
      compactionCount: effectiveCompactions
    }
  }

  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const userTurnCount =
    turnIndex !== null && turnIndex !== undefined
      ? Number(turnIndex)
      : Math.max(1, msgs.filter((m) => m?.role === 'user').length)

  const measuredChars =
    contextChars !== null && contextChars !== undefined
      ? Number(contextChars)
      : msgs.reduce((acc, m) => acc + String(m?.content || '').length, 0)

  const hasExplicitCue = EXPLICIT_MEMORY_CUE_RE.test(String(userText || ''))

  // Legacy / explicit `always` mode: keep Turn-1 recall active, still upgrading to `deep` after compaction
  if (cfg.mode === 'always') {
    if (effectiveCompactions >= 1 || measuredChars >= cfg.compactTriggerChars || isResumedSession) {
      return {
        shouldRecall: true,
        level: 'deep',
        tier: 'balanced',
        limit: 6,
        hydrateTop: 4,
        enableSag: true,
        reason: effectiveCompactions >= 1 ? 'post_compaction_deep' : isResumedSession ? 'resumed_session_deep' : 'context_pressure_deep',
        compactionCount: effectiveCompactions
      }
    }
    return {
      shouldRecall: true,
      level: 'fast',
      tier: 'fast',
      limit: 4,
      hydrateTop: 3,
      enableSag: false,
      reason: 'always_mode_default',
      compactionCount: effectiveCompactions
    }
  }

  // Sigma-style `delayed` mode: skip memory read on fresh uncompacted turns unless cued
  if (effectiveCompactions >= 1) {
    return {
      shouldRecall: true,
      level: 'deep',
      tier: effectiveCompactions >= 2 ? 'accurate' : 'balanced',
      limit: 6,
      hydrateTop: 4,
      enableSag: true,
      reason: 'post_compaction_deep',
      compactionCount: effectiveCompactions
    }
  }

  if (isResumedSession) {
    return {
      shouldRecall: true,
      level: 'deep',
      tier: 'balanced',
      limit: 5,
      hydrateTop: 3,
      enableSag: true,
      reason: 'resumed_session_deep',
      compactionCount: 0
    }
  }

  if (measuredChars >= cfg.compactTriggerChars) {
    return {
      shouldRecall: true,
      level: 'deep',
      tier: 'balanced',
      limit: 5,
      hydrateTop: 3,
      enableSag: true,
      reason: 'context_pressure_deep',
      compactionCount: 0
    }
  }

  if (hasExplicitCue) {
    return {
      shouldRecall: true,
      level: 'fast',
      tier: 'fast',
      limit: 4,
      hydrateTop: 3,
      enableSag: false,
      reason: 'explicit_history_cue',
      compactionCount: 0
    }
  }

  if (userTurnCount > 2 || isAsyncWakeup) {
    return {
      shouldRecall: true,
      level: 'fast',
      tier: 'fast',
      limit: 3,
      hydrateTop: 2,
      enableSag: false,
      reason: isAsyncWakeup ? 'async_wakeup_light' : 'mid_session_light',
      compactionCount: 0
    }
  }

  return {
    shouldRecall: false,
    level: 'skip',
    tier: null,
    limit: 0,
    hydrateTop: 0,
    enableSag: false,
    reason: 'fresh_uncompacted_native_kv',
    compactionCount: 0
  }
}
