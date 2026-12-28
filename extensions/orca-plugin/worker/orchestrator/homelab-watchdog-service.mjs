/**
 * worker/orchestrator/homelab-watchdog-service.mjs — Orchestrator Service for HomeLab OS Incident Bus
 *
 * Bridges `worker/runtime/homelab-watchdog.mjs` into Orca Super-Agent's capability kernel,
 * auto-scheduler cycle, quota-aware agent picker, and UI panel RPCs:
 *   - Strictly preserves Option A defaults (`mode: 'plan'`, daily cap 5, 30m cooldown,
 *     storm circuit-breaker, `m2`/`q2c` hard-isolated).
 *   - Non-blocking background polling (initial delay 90s, interval 5m) with single-instance lock.
 *   - Quota-aware agent selection (`pickWatchdogAgent`) prefers healthy `agy`/`claude`/`codex`.
 *   - Never touches the HomeLab OS repository directly; all calls go
 *     through `homelab-os-client.mjs` / `homelab-watchdog.mjs`.
 */

import { redactSecretTokens } from '../knowledge/index.mjs'
import {
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_DAILY_WAKE_BUDGET,
  DEFAULT_WATCHDOG_BUDGET_PATH,
  DEFAULT_WATCHDOG_MODE,
  callHomelabMcpTool,
  loadWatchdogBudget,
  runWatchdogTick
} from '../runtime/index.mjs'

export const DEFAULT_WATCHDOG_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_WATCHDOG_INITIAL_DELAY_MS = 90 * 1000
const CANDIDATE_AGENTS = ['agy', 'claude', 'codex']
const AGENT_ID_MAP = { agy: ['antigravity', 'agy'], claude: ['claude'], codex: ['codex'] }

function safeErr(err) {
  return redactSecretTokens(String(err?.message || err || 'unknown error')).slice(0, 260)
}

/**
 * Pick the healthiest available watchdog diagnosis agent from Orca's live quota roster.
 * Falls back cleanly to `'agy'` when roster telemetry is unavailable.
 */
export function pickWatchdogAgent(roster = [], preferredAgent = '') {
  const pref = String(preferredAgent || '').trim().toLowerCase()
  if (CANDIDATE_AGENTS.includes(pref)) return pref
  const rows = Array.isArray(roster) ? roster : []
  for (const agent of CANDIDATE_AGENTS) {
    const aliases = AGENT_ID_MAP[agent] || [agent]
    const match = rows.find((r) => {
      const id = String(r?.id || r?.agent || '').trim().toLowerCase()
      return aliases.includes(id)
    })
    if (match && match.available !== false && match.depleted !== true) {
      return agent
    }
  }
  return 'agy'
}

export async function getWatchdogStatusSnapshot({
  budgetPath = DEFAULT_WATCHDOG_BUDGET_PATH,
  callTool = callHomelabMcpTool,
  policy = {},
  roster = [],
  lastTick = null,
  nowMs = Date.now()
} = {}) {
  const dailyBudget =
    Number.isInteger(policy?.homelabWatchdogDailyBudget) && policy.homelabWatchdogDailyBudget > 0
      ? policy.homelabWatchdogDailyBudget
      : DEFAULT_DAILY_WAKE_BUDGET
  const budget = loadWatchdogBudget(budgetPath, nowMs)
  const selectedAgent = pickWatchdogAgent(roster, policy?.homelabWatchdogAgent)

  let listRes = null
  let error = null
  try {
    listRes = await callTool('homelab_incidents_list', { status: 'active' })
    if (!listRes?.ok) error = safeErr(listRes?.error || listRes?.errorCode || 'incidents unavailable')
  } catch (err) {
    error = safeErr(err)
  }

  const data = listRes?.ok ? listRes.data || {} : {}
  const summary = data.summary || {}
  const incidents = Array.isArray(data.incidents) ? data.incidents.slice(0, 20) : []

  return {
    ok: !error,
    enabled: policy?.homelabWatchdogEnabled !== false,
    mode: DEFAULT_WATCHDOG_MODE,
    agent: selectedAgent,
    dailyBudget,
    cooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
    blockedHosts: ['m2', 'q2c'],
    healthScore: typeof data.healthScore === 'number' ? data.healthScore : null,
    stormPaused: Boolean(summary.stormPaused),
    stormReason: summary.stormReason || null,
    summary: {
      open: Number(summary.open || 0),
      triaging: Number(summary.triaging || 0),
      escalated: Number(summary.escalated || 0),
      verifying: Number(summary.verifying || 0),
      activeTotal: Number(summary.activeTotal ?? incidents.length)
    },
    incidents,
    budget: {
      day: budget.day,
      wakesUsed: budget.wakesUsed,
      dailyBudget,
      activeCooldowns: Object.keys(budget.cooldowns || {}).length,
      recentHistory: Array.isArray(budget.history) ? budget.history.slice(-5).reverse() : []
    },
    lastTick: lastTick || null,
    checkedAt: nowMs,
    ...(error ? { error } : {})
  }
}

export function startHomelabWatchdogScheduler({
  trackDisposable = () => {},
  disablePoller = false,
  intervalMs = DEFAULT_WATCHDOG_INTERVAL_MS,
  initialDelayMs = DEFAULT_WATCHDOG_INITIAL_DELAY_MS,
  getPolicy = () => ({}),
  getRoster = () => [],
  isPaused = () => false,
  tickFn = runWatchdogTick,
  onTickComplete = null
} = {}) {
  let disposed = false
  let inFlight = false
  let initTimer = null
  let intervalTimer = null
  let lastTick = null

  const runTick = async ({ force = false, dryRun = false, agent = '' } = {}) => {
    if (disposed || inFlight) {
      return { ok: true, skipped: true, reason: inFlight ? 'IN_FLIGHT' : 'DISPOSED' }
    }
    const policy = getPolicy() || {}
    if (!force) {
      if (isPaused()) return { ok: true, skipped: true, reason: 'PAUSED' }
      if (policy.homelabWatchdogEnabled === false) return { ok: true, skipped: true, reason: 'DISABLED' }
    }
    const chosenAgent = pickWatchdogAgent(getRoster(), agent || policy.homelabWatchdogAgent)
    const dailyBudget =
      Number.isInteger(policy.homelabWatchdogDailyBudget) && policy.homelabWatchdogDailyBudget > 0
        ? policy.homelabWatchdogDailyBudget
        : DEFAULT_DAILY_WAKE_BUDGET

    inFlight = true
    try {
      // Strictly enforce Option A read-only `mode: 'plan'` on automated cycles
      const res = await tickFn({
        dryRun,
        mode: DEFAULT_WATCHDOG_MODE,
        agent: chosenAgent,
        dailyBudget,
        cooldownMinutes: DEFAULT_COOLDOWN_MINUTES
      })
      lastTick = {
        at: Date.now(),
        ok: Boolean(res?.ok),
        dryRun: Boolean(res?.dryRun),
        action: res?.action || 'unknown',
        agent: chosenAgent,
        incidentId: res?.incidentId || null,
        guardCode: res?.guardCode || null,
        error: res?.error ? safeErr(res.error) : null
      }
      if (typeof onTickComplete === 'function' && !disposed) {
        try { onTickComplete(res) } catch { /* ignore */ }
      }
      return res
    } catch (err) {
      const msg = safeErr(err)
      lastTick = { at: Date.now(), ok: false, dryRun, action: 'error', agent: chosenAgent, error: msg }
      return { ok: false, dryRun, mode: DEFAULT_WATCHDOG_MODE, agent: chosenAgent, action: 'error', error: msg }
    } finally {
      inFlight = false
    }
  }

  if (!disablePoller) {
    initTimer = setTimeout(() => {
      initTimer = null
      if (!disposed) void runTick({ dryRun: false }).catch(() => {})
    }, initialDelayMs)
    initTimer.unref?.()

    intervalTimer = setInterval(() => {
      if (!disposed) void runTick({ dryRun: false }).catch(() => {})
    }, intervalMs)
    intervalTimer.unref?.()
  }

  const stop = () => {
    disposed = true
    if (initTimer) { clearTimeout(initTimer); initTimer = null }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null }
  }
  trackDisposable({ dispose: stop })

  return { runTick, getLastTick: () => lastTick, stop }
}
