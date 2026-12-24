/**
 * freehand-protocol.mjs — Freehand Pure Dispatcher v2 Protocol, Prompt, Parser & Trace Extractors.
 *
 * Pure stateless module (zero child_process / filesystem mutation):
 *   - Pure Dispatcher v2 system prompt teaching the 6 structured primitives
 *     (`dispatch_worker`, `dispatch_fleet`, `board`, `memory`, `ask`, `reply`)
 *     and explicitly forbidding raw shell commands.
 *   - JSON / NDJSON / JSON-array / DeepSeek DSML action parser & incremental SSE reply extractor.
 *   - Context meter, active-job status block, ticket stage state machine, and loop message compactor.
 *   - Worker metadata (`[sa-worker]`), review verdict, and structured tool trace extractors.
 */

import os from 'node:os'

import {
  validateMcpProfileNames,
  validateSkillNames
} from '../knowledge/index.mjs'
import {
  getBlockedFleetHosts,
  getFleetHosts,
  getLocalHostId,
  isLocalFleetHost,
  stripAnsi
} from '../runtime/index.mjs'
import {
  DEFAULT_PREFIX_EPOCH_SIZE,
  DEFAULT_PREFIX_KEEP_RECENT,
  DEFAULT_PREFIX_TRIGGER_CHARS,
  compactWithPrefixLedger,
  computeMessagesPrefixSha256,
  createPrefixLedgerState
} from './prefix-ledger.mjs'
import { buildPlannerWorkerBrief, generateExecutionPlanId } from './plan-compiler.mjs'
import { SUPER_AGENT_ROSTER } from './super-agent.mjs'
import { MAX_PIPELINE_WAVES, VALID_WAVE_ADVANCE_MODES } from './wave-pipeline.mjs'

export const DEFAULT_FREEHAND_MAX_STEPS = 15
export const MAX_ADAPTIVE_TIMEOUT_SEC = 7200
export const MAX_DISPATCH_BATCH_WORKERS = 8

export const FREEHAND_V2_ACTIONS = Object.freeze([
  'dispatch_worker',
  'dispatch_batch',
  'dispatch_pipeline',
  'dispatch_planner',
  'dispatch_fleet',
  'board',
  'memory',
  'ask',
  'reply'
])

const VALID_WORKER_ROLES = new Set(['research', 'architect', 'implement', 'review', 'debug'])
const VALID_WORKER_MODES = new Set(['plan', 'build'])
const VALID_WORKER_EFFORTS = new Set(['low', 'medium', 'high', 'max'])
const VALID_WORKER_TIERS = new Set(['fast', 'balanced', 'deep'])
const VALID_WAKEUP_POLICIES = new Set(['each', 'barrier'])
const VALID_BOARD_OPS = new Set(['brief', 'list', 'put', 'list_artifacts', 'read_artifact'])
const VALID_MEMORY_OPS = new Set(['read', 'append', 'replace', 'search_memfw'])

function hasExplicitProp(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined)
}

function formatDiagnosticValue(raw) {
  if (typeof raw === 'string') return JSON.stringify(raw)
  try {
    const serialized = JSON.stringify(raw)
    return serialized !== undefined ? serialized : String(raw)
  } catch {
    return String(raw)
  }
}

function normalizeTimeoutSec(rawT) {
  if (rawT === undefined || rawT === null || rawT === '' || String(rawT).trim().toLowerCase() === 'auto') {
    return null
  }
  const num = Number(rawT)
  if (!Number.isFinite(num)) return null
  if (num === 0) return 0
  return Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(num)))
}

function normalizeStringList(raw, { lowercase = false, max = 16 } = {}) {
  let items = []
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) items = parsed
        else items = trimmed.split(/[,;\s]+/)
      } catch {
        items = trimmed.split(/[,;\s]+/)
      }
    } else {
      items = trimmed.split(/[,;\s]+/)
    }
  }
  const seen = new Set()
  const out = []
  for (const item of items) {
    let clean = String(item ?? '').trim()
    if (lowercase) clean = clean.toLowerCase()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

function parseBoolParam(val) {
  if (typeof val === 'boolean') return val
  if (typeof val === 'number') return val !== 0
  const s = String(val ?? '').trim().toLowerCase()
  return s === 'true' || s === '1' || s === 'yes'
}

function extractRawSubagents(obj) {
  if (!obj || typeof obj !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(obj, 'subagents') && obj.subagents !== undefined) {
    return obj.subagents
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'maxSubagents') && obj.maxSubagents !== undefined) {
    return obj.maxSubagents
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'max_subagents') && obj.max_subagents !== undefined) {
    return obj.max_subagents
  }
  return undefined
}

function validateSubagentsParam(raw) {
  if (raw === undefined) {
    return { ok: true, value: undefined }
  }
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= 0 && raw <= 6) {
      return { ok: true, value: raw }
    }
    return {
      ok: false,
      error: `invalid subagents "${String(raw)}" (allowed: auto, max, or integer 0..6)`
    }
  }
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase()
    if (s === 'auto' || s === 'max') {
      return { ok: true, value: s }
    }
    if (/^\d+$/.test(s)) {
      const n = Number(s)
      if (Number.isInteger(n) && n >= 0 && n <= 6) {
        return { ok: true, value: n }
      }
    }
    return {
      ok: false,
      error: `invalid subagents "${raw}" (allowed: auto, max, or integer 0..6)`
    }
  }
  let display
  try {
    display = JSON.stringify(raw)
  } catch {
    display = String(raw)
  }
  return {
    ok: false,
    error: `invalid subagents "${display}" (allowed: auto, max, or integer 0..6)`
  }
}

function validateDispatchWorkerFields(raw, { requireBrief = true, prefix = 'dispatch_worker' } = {}) {
  const errors = []
  const fields = {}

  if (requireBrief) {
    if (hasExplicitProp(raw, 'brief')) {
      if (typeof raw.brief !== 'string' || !raw.brief.trim()) {
        errors.push(`${prefix}: invalid "brief" ${formatDiagnosticValue(raw.brief)} (must be a non-empty string)`)
      } else {
        fields.brief = raw.brief.trim()
      }
    } else if (hasExplicitProp(raw, 'prompt')) {
      if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
        errors.push(`${prefix}: invalid "brief" ${formatDiagnosticValue(raw.prompt)} (must be a non-empty string)`)
      } else {
        fields.brief = raw.prompt.trim()
      }
    } else if (hasExplicitProp(raw, 'task')) {
      if (typeof raw.task !== 'string' || !raw.task.trim()) {
        errors.push(`${prefix}: invalid "brief" ${formatDiagnosticValue(raw.task)} (must be a non-empty string)`)
      } else {
        fields.brief = raw.task.trim()
      }
    } else {
      errors.push(`${prefix}: missing required non-empty "brief"`)
    }
  }

  if (hasExplicitProp(raw, 'role')) {
    if (typeof raw.role !== 'string') {
      errors.push(`${prefix}: invalid "role" ${formatDiagnosticValue(raw.role)} (allowed: research, architect, implement, review, debug)`)
    } else {
      const normRole = raw.role.trim().toLowerCase()
      if (!VALID_WORKER_ROLES.has(normRole)) {
        errors.push(`${prefix}: invalid "role" ${formatDiagnosticValue(raw.role)} (allowed: research, architect, implement, review, debug)`)
      } else {
        fields.role = normRole
      }
    }
  }

  if (hasExplicitProp(raw, 'mode')) {
    if (typeof raw.mode !== 'string') {
      errors.push(`${prefix}: invalid "mode" ${formatDiagnosticValue(raw.mode)} (allowed: plan, build)`)
    } else {
      const normMode = raw.mode.trim().toLowerCase()
      if (!VALID_WORKER_MODES.has(normMode)) {
        errors.push(`${prefix}: invalid "mode" ${formatDiagnosticValue(raw.mode)} (allowed: plan, build)`)
      } else {
        fields.mode = normMode
      }
    }
  }

  if (hasExplicitProp(raw, 'effort')) {
    if (typeof raw.effort !== 'string') {
      errors.push(`${prefix}: invalid "effort" ${formatDiagnosticValue(raw.effort)} (allowed: low, medium, high, max)`)
    } else {
      const normEffort = raw.effort.trim().toLowerCase()
      if (!VALID_WORKER_EFFORTS.has(normEffort)) {
        errors.push(`${prefix}: invalid "effort" ${formatDiagnosticValue(raw.effort)} (allowed: low, medium, high, max)`)
      } else {
        fields.effort = normEffort
      }
    }
  }

  if (hasExplicitProp(raw, 'tier')) {
    if (typeof raw.tier !== 'string') {
      errors.push(`${prefix}: invalid "tier" ${formatDiagnosticValue(raw.tier)} (allowed: fast, balanced, deep)`)
    } else {
      const normTier = raw.tier.trim().toLowerCase()
      if (!VALID_WORKER_TIERS.has(normTier)) {
        errors.push(`${prefix}: invalid "tier" ${formatDiagnosticValue(raw.tier)} (allowed: fast, balanced, deep)`)
      } else {
        fields.tier = normTier
      }
    }
  }

  if (hasExplicitProp(raw, 'agent')) {
    if (typeof raw.agent !== 'string' || !raw.agent.trim()) {
      errors.push(`${prefix}: invalid "agent" ${formatDiagnosticValue(raw.agent)} (must be a non-empty string)`)
    } else {
      fields.agent = raw.agent.trim()
    }
  }

  const subCheck = validateSubagentsParam(extractRawSubagents(raw))
  if (!subCheck.ok) {
    errors.push(`${prefix}: ${subCheck.error}`)
  } else if (subCheck.value !== undefined) {
    fields.subagents = subCheck.value
  }

  if (hasExplicitProp(raw, 'skills')) {
    const skCheck = validateSkillNames(raw.skills)
    if (!skCheck.ok) {
      for (const e of skCheck.errors || [skCheck.error]) {
        errors.push(`${prefix}: ${e}`)
      }
    } else if (skCheck.skills !== undefined) {
      fields.skills = skCheck.skills
    }
  }

  if (hasExplicitProp(raw, 'mcps')) {
    const mcpCheck = validateMcpProfileNames(raw.mcps)
    if (!mcpCheck.ok) {
      for (const e of mcpCheck.errors || [mcpCheck.error]) {
        errors.push(`${prefix}: ${e}`)
      }
    } else if (mcpCheck.mcps !== undefined) {
      fields.mcps = mcpCheck.mcps
    }
  }

  return { ok: errors.length === 0, errors, fields }
}

function attachParseDiagnostics(actions, structuredErrors = [], batchErrors = []) {
  const out = Array.isArray(actions) ? actions : []
  const sErrs = Array.isArray(structuredErrors) ? structuredErrors : []
  const bErrs = Array.isArray(batchErrors) ? batchErrors : []
  Object.defineProperty(out, 'structuredErrors', {
    value: sErrs,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(out, 'batchErrors', {
    value: bErrs,
    enumerable: false,
    configurable: true
  })
  return out
}

/**
 * Minimalist Pure Dispatcher v2 system prompt (~160 words):
 * teaches the 6 structured primitives (`dispatch_worker`, `dispatch_fleet`, `board`,
 * `memory`, `ask`, `reply`) and explicitly forbids raw shell commands.
 */
export function buildFreehandSystemPrompt({
  worktreeName,
  worktreePath,
  memoryFile,
  scratchDir,
  roleBindings = null,
  disabledVendors = null,
  targetHost = null
}) {
  const localHostId = getLocalHostId()
  const fleetHosts = getFleetHosts()
  const blockedHosts = getBlockedFleetHosts()
  const pinnedEntries =
    roleBindings && typeof roleBindings === 'object'
      ? Object.entries(roleBindings).filter(([, agentId]) => typeof agentId === 'string' && agentId && agentId !== 'auto')
      : []
  const disabledList = Array.isArray(disabledVendors)
    ? disabledVendors.map((v) => String(v || '').trim()).filter(Boolean)
    : []
  const cleanHost = String(targetHost || localHostId).trim().toLowerCase()
  const hostObj = fleetHosts.find((h) => h.id === cleanHost) || null
  const blockedNote = blockedHosts.length > 0 ? `, blocked: ${blockedHosts.join(',')}` : ''
  const fleetSummary = fleetHosts
    .map((h) => `${h.id}(${h.os}${h.supportsEgo ? '+ego' : ''})`)
    .join(', ')

  const lines = [
    'You are the single-pane Super-Agent Router in Orca (dsh-superagent; PURE DISPATCHER v2). Reply ONLY with a single JSON object (or one JSON per line / `dispatch_batch` for parallel dispatches; no prose/XML/DSML):',
    '1) {"action":"dispatch_worker","role":"research|architect|implement|review|debug","label":"<中文短标题>","brief":"<任务说明>","mode":"plan|build","effort":"low|medium|high|max","agent":"auto","subagents":"auto","model":"","excludeVendors":[],"skills":[],"mcps":[],"outputFile":"","withMemory":false,"timeoutSec":"auto"}',
    '2) {"action":"dispatch_batch","wakeupPolicy":"each|barrier","workers":[{"role":"...","label":"<中文短标题>","brief":"<独立切片>","mode":"plan|build","effort":"medium|high|max","agent":"auto","subagents":"auto","skills":[],"mcps":[],"outputFile":""}]}',
    '3) {"action":"dispatch_pipeline","title":"<多波次任务>","waves":[{"label":"Wave1","wakeupPolicy":"barrier","workers":[...]},{"label":"Wave2","advanceMode":"brain|auto","goalHint":"<下一波目标>","workers":[]}]}',
    '4) {"action":"dispatch_planner","title":"<规划主题>","goal":"<完整需求>","constraints":[],"planReview":true,"effort":"high","agent":"auto"}',
    '5) {"action":"dispatch_fleet","host":"<node>","hosts":[],"label":"<中文短标题>","command":"<remote cmd>","ego":false,"timeoutSec":"auto"}',
    '6) {"action":"board","op":"brief|list|put|list_artifacts|read_artifact","kind":"","key":"","value":"","path":"","offset":0,"limit":16000}',
    '7) {"action":"memory","op":"read|append|replace|search_memfw","content":"","query":"","limit":6}',
    '8) {"action":"ask","question":"<中文问题>","options":["<opt1>","<opt2>"],"context":"<1-2 facts>"}',
    '9) {"action":"reply","content":"<中文Markdown总结>","memoryProposals":[]}',
    '',
    'Runtime:',
    `- Workspace: ${worktreeName || 'default'} (${worktreePath || os.homedir()})`,
    `- Memory ($SA_MEMORY_FILE): ${memoryFile} | Scratch ($SA_SCRATCH_DIR): ${scratchDir} | Blackboard ($SA_BLACKBOARD_BRIEF_FILE)`,
    '- Workers (sa-worker): default `agent:"auto"`, Chinese `label`, distinct `--output-file` scratch names, `--role architect` / `dispatch_planner` for codebase-grounded planning (auto-reviewed & compiled into waves), `subagents:"auto"|N`; parallel `build` auto-isolates worktrees.',
    '- Parallel slicing: split composite work into 2–5 small single-concern slices via `dispatch_batch` (default `wakeupPolicy:"each"`, `"barrier"` for joins; `dispatch_pipeline` for multi-wave); `plan` slices forbid full test suites.',
    `- Fleet (${fleetHosts.length} nodes${blockedNote}; sa-fleet): use \`dispatch_fleet\` for remote hosts/ego.`
  ]
  if (cleanHost === 'auto') {
    lines.push(
      `- Target machine ($SA_TARGET_HOST): auto — pick authorized fleet machine(s) via \`dispatch_fleet\` (${fleetSummary}${blockedNote}).`
    )
  } else if (hostObj && !isLocalFleetHost(hostObj.id)) {
    lines.push(
      `- Default target machine ($SA_TARGET_HOST): ${hostObj.id} (${hostObj.label}, ${hostObj.os}) — use \`dispatch_fleet\` with \`host:"${hostObj.id}"\`${hostObj.supportsEgo ? ' (or `ego:true` for browser tasks)' : ''}.`
    )
  }
  if (pinnedEntries.length > 0) {
    lines.push(
      `- Pinned role bindings (applied automatically by worker roles): ${pinnedEntries.map(([r, a]) => `${r}=${a}`).join(', ')}`
    )
  }
  if (disabledList.length > 0) {
    lines.push(
      `- Disabled vendors (policy-enforced across routing & failover): ${disabledList.join(', ')}`
    )
  }
  lines.push(
    '',
    'Rules (enforced at runtime):',
    '- NEVER run raw shell commands (`git`/`ls`/`cat`/`rg`/`ps`) or `{"action":"bash"}` (blocked); use `dispatch_worker`, `dispatch_fleet`, `board`, and `memory` instead.',
    '- Live job status is auto-injected in `[Active Background Jobs]`; never poll workers.',
    '- Multi-wave quorum peer review: run end-to-end without pausing on `reply`/`ask`; loop implement→2-vendor review→fix up to 3 rounds until P0=0 & P1=0, auto-merge green PRs via `sa-pr-merge`, and reserve `ask` strictly for missing credentials or destructive ops.',
    '- Clean `memfw` items in `reply.memoryProposals` auto-commit after peer review; name real models (e.g. `MiniMax-M4`) and watch `[METER]`.',
  )
  return lines.join('\n')
}

/**
 * Context hygiene for long Freehand loops: defaults to content-addressed epoch
 * compaction (`strategy: 'epoch_ledger'`) via `compactWithPrefixLedger` so prior
 * history stays byte-for-byte immutable between epoch freezes (preserving LLM
 * KV/prompt caches), with explicit `strategy: 'sliding'` fallback.
 * Never touches `$SA_MEMORY_FILE`, grounding blocks, or user messages.
 */
export function compactFreehandLoopMessages(loopMessages, opts = {}) {
  const {
    keepRecentResults = DEFAULT_PREFIX_KEEP_RECENT,
    strategy = 'epoch_ledger',
    ledgerState = null,
    epochSize = DEFAULT_PREFIX_EPOCH_SIZE,
    triggerChars = DEFAULT_PREFIX_TRIGGER_CHARS
  } = opts || {}

  if (!Array.isArray(loopMessages)) return

  if (strategy === 'sliding') {
    const toolMsgIndices = []
    for (let i = 0; i < loopMessages.length; i += 1) {
      const m = loopMessages[i]
      if (
        m?.role === 'user' &&
        typeof m.content === 'string' &&
        (m.content.startsWith('[BASH ') || m.content.startsWith('[BOARD ') || m.content.startsWith('[MEMORY '))
      ) {
        toolMsgIndices.push(i)
      }
    }
    const cutoff = toolMsgIndices.length - keepRecentResults
    if (cutoff <= 0) {
      return {
        compacted: false,
        compactedCount: 0,
        compactedChars: 0,
        strategy: 'sliding',
        epoch: 0,
        prefixSha256: computeMessagesPrefixSha256(loopMessages),
        prefixPreserved: true,
        prefixMutated: false
      }
    }
    let compactedCount = 0
    let compactedChars = 0
    for (let k = 0; k < cutoff; k += 1) {
      const idx = toolMsgIndices[k]
      const msg = loopMessages[idx]
      if (msg._compacted) continue
      const origLen = msg.content.length
      const firstLine = msg.content.split('\n')[0] || '[BASH]'
      const logMatch = msg.content.match(/full log saved to ([^\]]+)/)
      const logHint = msg._logPath || (logMatch ? logMatch[1].trim() : null)
      msg.content = `${firstLine}\n[compacted earlier tool output (${origLen} chars)${logHint ? `; full log: ${logHint}` : ''}]`
      msg._compacted = true
      compactedCount += 1
      compactedChars += origLen
    }
    return {
      compacted: compactedCount > 0,
      compactedCount,
      compactedChars,
      strategy: 'sliding',
      epoch: 0,
      prefixSha256: computeMessagesPrefixSha256(loopMessages),
      prefixPreserved: compactedCount === 0,
      prefixMutated: compactedCount > 0
    }
  }

  // Legacy stateless one-shot callers that pass only `{ keepRecentResults }` without
  // `ledgerState`, `strategy`, `epochSize`, or `triggerChars` expect immediate compaction
  // beyond `keepRecentResults`, still formatted with structured prefix-ledger anchors.
  const isLegacyStatelessCall =
    ledgerState === null &&
    opts?.strategy === undefined &&
    opts?.epochSize === undefined &&
    opts?.triggerChars === undefined
  const effectiveLedger = ledgerState || createPrefixLedgerState()
  const res = compactWithPrefixLedger(loopMessages, effectiveLedger, {
    keepRecentResults,
    epochSize: isLegacyStatelessCall ? 1 : epochSize,
    triggerChars
  })
  return {
    compacted: res.compacted,
    compactedCount: res.compactedCount,
    compactedChars: res.compactedChars,
    strategy: 'epoch_ledger',
    epoch: res.epoch,
    prefixSha256: res.prefixSha256,
    prefixPreserved: res.prefixPreserved,
    prefixMutated: res.prefixMutated
  }
}

export function formatMeter({
  step,
  maxSteps,
  elapsedMs,
  ctxChars,
  memoryBytes,
  memoryLines,
  roster = []
}) {
  const sec = Math.max(0, Math.round(Number(elapsedMs || 0) / 1000))
  const ctxK = ctxChars >= 1000 ? `${(ctxChars / 1000).toFixed(1)}k` : `${ctxChars}`
  const memStr = memoryBytes >= 1024 ? `${(memoryBytes / 1024).toFixed(1)}KB` : `${memoryBytes}B`
  const quotaItems = (roster || [])
    .filter((a) => a.available && !a.depleted)
    .sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
    .slice(0, 6)
    .map((a) => `${a.id}:${a.remainingPct !== null && a.remainingPct !== undefined ? `${a.remainingPct}%` : 'ok'}`)
    .join(', ')

  return `[METER] step=${step}/${maxSteps} | elapsed=${sec}s | ctx=${ctxK} chars | memory=${memStr} (${memoryLines}L)${quotaItems ? ` | quotas: ${quotaItems}` : ''}`
}

/**
 * Format a compact real-time `[Active Background Jobs]` block for Brain turn context
 * (both `new` turns and `async_wakeup` turns) so Brain always knows which background jobs
 * are alive, their elapsed/last-alive times, real `agentId`, and `outputFile`.
 */
export function formatActiveBackgroundJobsBlock(jobs = [], { nowMs = Date.now(), excludeJobId = null } = {}) {
  const list = (Array.isArray(jobs) ? jobs : []).filter((j) => {
    if (!j) return false
    const id = j.id || j.jobId
    if (excludeJobId && id === excludeJobId) return false
    const status = String(j.status || 'running').toLowerCase()
    return status === 'running' || status === 'working'
  })
  if (list.length === 0) return ''

  const resolveAgentId = (j) => {
    const candidates = [
      j.pill?.agentId,
      j.act?._resolvedAgent,
      j.agentId
    ]
    for (const c of candidates) {
      const clean = String(c || '').trim()
      if (clean && clean !== 'sa-worker' && clean !== 'auto') return clean
    }
    const cmdMatch = String(j.act?.command || '').match(/(?:^|\s)(?:--agent|-a)\s+([a-zA-Z0-9._-]+)/)
    if (cmdMatch?.[1] && cmdMatch[1].toLowerCase() !== 'auto') return cmdMatch[1]
    return String(j.pill?.agentId || j.agentId || 'worker').trim()
  }

  const lines = list.map((j) => {
    const p = j.pill || {}
    const jobId = j.id || j.jobId || 'unknown'
    const title = String(p.title || j.title || j.act?.label || '后台任务').replace(/\s+/g, ' ').trim()
    const agentId = resolveAgentId(j)
    const startedAt = Number(j.startedAt || p.startedAt || nowMs)
    const elapsedSec =
      typeof j.elapsedSec === 'number' && Number.isFinite(j.elapsedSec)
        ? Math.max(0, Math.round(j.elapsedSec))
        : Math.max(0, Math.round((nowMs - startedAt) / 1000))
    const lastAliveAt = Number(p.lastAliveAt || j.lastAliveAt || 0)
    const lastAliveSec =
      typeof j.lastAliveSec === 'number' && Number.isFinite(j.lastAliveSec)
        ? Math.max(0, Math.round(j.lastAliveSec))
        : lastAliveAt > 0
          ? Math.max(0, Math.round((nowMs - lastAliveAt) / 1000))
          : Math.max(0, Math.round(Number(p.idleMs ?? j.idleMs ?? 0) / 1000))
    const outputFile = String(p.outputFilePath || j.outputFilePath || j.outputFile || '').trim() || 'none'
    const procCount = Number(p.procCount ?? j.procCount ?? 1)
    const state = String(p.activityState || j.activityState || 'active')
    const procs = procCount > 1 ? ` · ${procCount} procs` : ''
    const tailRaw = String(p.progressTail || j.progressTail || '').replace(/\s+/g, ' ').trim()
    const tail = tailRaw ? ` | tail: ${tailRaw.slice(-100)}` : ''
    return `- jobId=${jobId} | title="${title}" | agentId=${agentId} | elapsedSec=${elapsedSec}s | lastAliveSec=${lastAliveSec}s | outputFile=${outputFile} | state=${state}${procs}${tail}`
  })

  return `[Active Background Jobs (${list.length}) — LIVE & actively monitored by Conductor watchdog; do NOT run ps/date/for to poll them, do NOT report them as failed, and do NOT re-dispatch unless user asks]\n${lines.join('\n')}`
}

function unescapeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

const DSML_PREFIX_RE = /(?:[｜|]\s*)+DSML(?:\s*[｜|])+/i

/**
 * Detect raw/broken protocol output (malformed JSON or leaked DSML/XML tool tags)
 * so the supervisor loop triggers a format-correction retry instead of leaking raw
 * protocol syntax into the user-facing chat bubble.
 */
export function looksLikeMalformedProtocolOutput(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  if (/"action"\s*:/.test(s) || s.startsWith('{')) return true
  if (DSML_PREFIX_RE.test(s)) return true
  if (/<\s*\/?\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:calls|invoke|parameter|function_calls)\b/i.test(s)) return true
  return false
}

function normalizeFreehandActionObject(obj) {
  if (!obj || typeof obj !== 'object') return null
  const rawAction = String(obj.action || '').trim().toLowerCase()

  if (rawAction === 'dispatch_worker') {
    const validated = validateDispatchWorkerFields(obj, { requireBrief: true, prefix: 'dispatch_worker' })
    if (!validated.ok) return null
    const brief = validated.fields.brief
    const role = validated.fields.role ?? 'implement'
    const mode = validated.fields.mode ?? ''
    const effort = validated.fields.effort ?? ''
    const agent = validated.fields.agent ?? 'auto'
    const model = String(obj.model || '').trim()
    const context = String(obj.context || '').trim()
    const tier = validated.fields.tier ?? ''
    const excludeVendors = normalizeStringList(
      obj.excludeVendors ?? obj.exclude_vendors ?? obj.excludeVendor ?? obj.exclude_vendor ?? [],
      { lowercase: true }
    )
    const outputFile = String(obj.outputFile ?? obj.output_file ?? '').trim()
    const withMemory = parseBoolParam(obj.withMemory ?? obj.with_memory ?? false)
    const timeoutSec = normalizeTimeoutSec(obj.timeoutSec ?? obj.timeout_s)
    const subagents = validated.fields.subagents
    const skills = validated.fields.skills
    const mcps = validated.fields.mcps
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    return {
      action: 'dispatch_worker',
      role,
      label,
      brief,
      mode,
      effort,
      agent,
      model,
      ...(context ? { context } : {}),
      ...(tier ? { tier } : {}),
      ...(subagents !== undefined ? { subagents } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(mcps !== undefined ? { mcps } : {}),
      excludeVendors,
      outputFile,
      withMemory,
      timeoutSec
    }
  }

  if (rawAction === 'dispatch_fleet') {
    const command = String(obj.command ?? '').trim()
    const list = parseBoolParam(obj.list ?? false) || String(obj.op || '').trim().toLowerCase() === 'list'
    if (!command && !list) return null
    const host = String(obj.host || '').trim()
    const hosts = normalizeStringList(obj.hosts ?? [], { lowercase: false, max: 32 })
    const ego = parseBoolParam(obj.ego ?? false)
    const timeoutSec = normalizeTimeoutSec(obj.timeoutSec ?? obj.timeout_s)
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    return {
      action: 'dispatch_fleet',
      host,
      hosts,
      label,
      command,
      ego,
      ...(list ? { list: true } : {}),
      timeoutSec
    }
  }

  if (rawAction === 'board') {
    const op = String(obj.op || '').trim().toLowerCase()
    if (!VALID_BOARD_OPS.has(op)) return null
    const rawValue = obj.value
    const value =
      typeof rawValue === 'string'
        ? rawValue
        : rawValue !== undefined && rawValue !== null
          ? JSON.stringify(rawValue)
          : ''
    const rawOffset = Number(obj.offset ?? 0)
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const rawLimit = Number(obj.limit ?? 4000)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(32000, Math.floor(rawLimit))) : 4000
    const paths = normalizeStringList(obj.paths ?? [], { lowercase: false, max: 32 })
    return {
      action: 'board',
      op,
      kind: String(obj.kind || '').trim(),
      key: String(obj.key || '').trim(),
      value,
      ...(typeof obj.summary === 'string' && obj.summary.trim() ? { summary: obj.summary.trim() } : {}),
      ...(typeof obj.detail === 'string' && obj.detail.trim() ? { detail: obj.detail.trim() } : {}),
      ...(paths.length > 0 ? { paths } : {}),
      ...(typeof obj.status === 'string' && obj.status.trim() ? { status: obj.status.trim().toLowerCase() } : {}),
      path: String(obj.path ?? obj.file ?? '').trim(),
      offset,
      limit
    }
  }

  if (rawAction === 'memory') {
    const op = String(obj.op || '').trim().toLowerCase()
    if (!VALID_MEMORY_OPS.has(op)) return null
    const rawLimit = Number(obj.limit ?? 6)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(20, Math.floor(rawLimit))) : 6
    return {
      action: 'memory',
      op,
      content: typeof obj.content === 'string' ? obj.content : '',
      query: String(obj.query || '').trim(),
      limit
    }
  }

  if (rawAction === 'bash' && typeof obj.command === 'string' && obj.command.trim()) {
    return {
      action: 'bash',
      command: obj.command.trim(),
      timeoutSec: normalizeTimeoutSec(obj.timeout_s ?? obj.timeoutSec),
      label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    }
  }

  if (rawAction === 'reply' && typeof obj.content === 'string') {
    const rawProposals = Array.isArray(obj.memoryProposals)
      ? obj.memoryProposals
      : Array.isArray(obj.memory_proposals)
        ? obj.memory_proposals
        : null
    const memoryProposals = rawProposals
      ? rawProposals
          .filter((p) => p && typeof p === 'object' && typeof p.title === 'string' && typeof (p.body ?? p.content) === 'string')
          .slice(0, 6)
          .map((p) => ({
            ...(typeof p.destination === 'string' && p.destination.trim() ? { destination: p.destination.trim().slice(0, 16) } : {}),
            title: String(p.title || '').trim().slice(0, 120),
            body: String(p.body ?? p.content ?? '').trim().slice(0, 6000),
            type: typeof p.type === 'string' ? p.type.trim().slice(0, 24) : 'decision',
            privacy: typeof p.privacy === 'string' ? p.privacy.trim().slice(0, 16) : '',
            ...(typeof p.cue === 'string' && p.cue.trim() ? { cue: p.cue.trim().slice(0, 260) } : {}),
            ...(typeof p.evidence === 'string' && p.evidence.trim() ? { evidence: p.evidence.trim().slice(0, 500) } : {}),
            ...(typeof p.domain === 'string' && p.domain.trim() ? { domain: p.domain.trim().slice(0, 64) } : {}),
            ...(typeof p.skillName === 'string' && p.skillName.trim() ? { skillName: p.skillName.trim().slice(0, 64) } : {}),
            reason: typeof p.reason === 'string' ? p.reason.trim().slice(0, 220) : ''
          }))
          .filter((p) => p.title.length >= 2 && p.body.length >= 6)
      : []
    return {
      action: 'reply',
      content: obj.content.trim(),
      ...(memoryProposals.length > 0 ? { memoryProposals } : {})
    }
  }

  if (rawAction === 'ask' && typeof obj.question === 'string' && obj.question.trim()) {
    let options = []
    if (Array.isArray(obj.options)) {
      options = obj.options.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
    } else if (typeof obj.options === 'string' && obj.options.trim()) {
      try {
        const parsedOpts = JSON.parse(obj.options)
        if (Array.isArray(parsedOpts)) options = parsedOpts.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
      } catch {
        options = obj.options.split(/\r?\n|\|/).map((x) => x.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean).slice(0, 6)
      }
    }
    return {
      action: 'ask',
      question: obj.question.trim(),
      options,
      context: typeof obj.context === 'string' ? obj.context.trim().slice(0, 800) : ''
    }
  }

  return null
}

function parseWorkersArray(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed
      } catch {
        return null
      }
    }
  }
  return null
}

function expandWorkerListWithBatchRules(rawWorkers, containerObj, { prefix, defaultWakeupPolicy = 'each' }) {
  const errors = []
  if (!Array.isArray(rawWorkers) || rawWorkers.length === 0) {
    errors.push(`${prefix}: "workers" must be a non-empty array`)
    return { ok: false, workers: [], wakeupPolicy: defaultWakeupPolicy, errors }
  }
  if (rawWorkers.length > MAX_DISPATCH_BATCH_WORKERS) {
    errors.push(
      `${prefix}: workers count (${rawWorkers.length}) exceeds maximum of ${MAX_DISPATCH_BATCH_WORKERS}; split into smaller batches`
    )
  }

  const batchFieldCheck = validateDispatchWorkerFields(containerObj, { requireBrief: false, prefix })
  if (!batchFieldCheck.ok) {
    errors.push(...batchFieldCheck.errors)
  }

  let wakeupPolicy = defaultWakeupPolicy
  if (hasExplicitProp(containerObj, 'wakeupPolicy')) {
    if (typeof containerObj.wakeupPolicy !== 'string') {
      errors.push(`${prefix}: invalid "wakeupPolicy" ${formatDiagnosticValue(containerObj.wakeupPolicy)} (allowed: each, barrier)`)
    } else {
      const normPolicy = containerObj.wakeupPolicy.trim().toLowerCase()
      if (!VALID_WAKEUP_POLICIES.has(normPolicy)) {
        errors.push(`${prefix}: invalid "wakeupPolicy" ${formatDiagnosticValue(containerObj.wakeupPolicy)} (allowed: each, barrier)`)
      } else {
        wakeupPolicy = normPolicy
      }
    }
  }

  const inherited = { ...batchFieldCheck.fields }
  for (const key of ['model', 'context', 'excludeVendors', 'exclude_vendors', 'withMemory', 'with_memory', 'timeoutSec', 'timeout_s']) {
    if (containerObj[key] !== undefined && containerObj[key] !== null && containerObj[key] !== '') {
      inherited[key] = containerObj[key]
    }
  }

  const expanded = []
  for (let i = 0; i < rawWorkers.length; i += 1) {
    const item = rawWorkers[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${prefix}: workers[${i}]: worker entry must be a JSON object`)
      continue
    }
    const itemCheck = validateDispatchWorkerFields(item, {
      requireBrief: true,
      prefix: `${prefix}: workers[${i}]`
    })
    if (!itemCheck.ok) {
      errors.push(...itemCheck.errors)
      continue
    }
    const merged = { ...inherited, ...item, ...itemCheck.fields, action: 'dispatch_worker' }
    delete merged.maxSubagents
    delete merged.max_subagents
    if (itemCheck.fields.subagents !== undefined) {
      merged.subagents = itemCheck.fields.subagents
    } else if (batchFieldCheck.fields.subagents !== undefined) {
      merged.subagents = batchFieldCheck.fields.subagents
    } else {
      delete merged.subagents
    }
    if (itemCheck.fields.skills !== undefined) {
      merged.skills = itemCheck.fields.skills
    } else if (batchFieldCheck.fields.skills !== undefined) {
      merged.skills = batchFieldCheck.fields.skills
    } else {
      delete merged.skills
    }
    if (itemCheck.fields.mcps !== undefined) {
      merged.mcps = itemCheck.fields.mcps
    } else if (batchFieldCheck.fields.mcps !== undefined) {
      merged.mcps = batchFieldCheck.fields.mcps
    } else {
      delete merged.mcps
    }
    const normalized = normalizeFreehandActionObject(merged)
    if (!normalized) {
      errors.push(`${prefix}: workers[${i}]: invalid worker entry`)
      continue
    }
    expanded.push(normalized)
  }

  if (errors.length > 0) {
    return { ok: false, workers: [], wakeupPolicy, errors }
  }
  return { ok: true, workers: expanded, wakeupPolicy, errors: [] }
}

function validateRawWaveMetadata(rawW, { prefix }) {
  const errors = []
  for (const labelKey of ['label', 'title']) {
    if (hasExplicitProp(rawW, labelKey) && typeof rawW[labelKey] !== 'string') {
      errors.push(`${prefix}: "${labelKey}" must be a string (got ${formatDiagnosticValue(rawW[labelKey])})`)
    }
  }
  for (const hintKey of ['goalHint', 'goal', 'brief', 'instruction']) {
    if (hasExplicitProp(rawW, hintKey) && typeof rawW[hintKey] !== 'string') {
      errors.push(`${prefix}: "${hintKey}" must be a string (got ${formatDiagnosticValue(rawW[hintKey])})`)
    }
  }
  const explicitLabel = (typeof rawW.label === 'string' ? rawW.label : typeof rawW.title === 'string' ? rawW.title : '').trim()
  const goalHint = (
    typeof rawW.goalHint === 'string'
      ? rawW.goalHint
      : typeof rawW.goal === 'string'
        ? rawW.goal
        : typeof rawW.brief === 'string'
          ? rawW.brief
          : typeof rawW.instruction === 'string'
            ? rawW.instruction
            : ''
  ).trim()
  return { ok: errors.length === 0, explicitLabel, goalHint, errors }
}

function validateSubsequentPipelineWaves(rawSubsequentWaves, { prefix, startIndex = 1 }) {
  const errors = []
  const waves = []
  if (!Array.isArray(rawSubsequentWaves)) {
    errors.push(`${prefix}: subsequent waves must be an array`)
    return { ok: false, waves: [], errors }
  }
  for (let i = 0; i < rawSubsequentWaves.length; i += 1) {
    const waveIdx = startIndex + i
    const rawW = rawSubsequentWaves[i]
    const wPrefix = `${prefix}: waves[${waveIdx}]`
    if (!rawW || typeof rawW !== 'object' || Array.isArray(rawW)) {
      errors.push(`${wPrefix}: wave entry must be a JSON object`)
      continue
    }
    let advanceMode = 'brain'
    if (hasExplicitProp(rawW, 'advanceMode')) {
      if (typeof rawW.advanceMode !== 'string' || !VALID_WAVE_ADVANCE_MODES.has(rawW.advanceMode.trim().toLowerCase())) {
        errors.push(`${wPrefix}: invalid "advanceMode" ${formatDiagnosticValue(rawW.advanceMode)} (allowed: brain, auto)`)
        continue
      }
      advanceMode = rawW.advanceMode.trim().toLowerCase()
    }
    const metaRes = validateRawWaveMetadata(rawW, { prefix: wPrefix })
    if (!metaRes.ok) {
      errors.push(...metaRes.errors)
      continue
    }
    const { explicitLabel, goalHint } = metaRes
    const hasWorkersProp = hasExplicitProp(rawW, 'workers')
    let normalizedWorkers = []
    let wakeupPolicy = 'barrier'

    if (hasWorkersProp) {
      const parsedW = parseWorkersArray(rawW.workers)
      if (!parsedW || parsedW.length === 0) {
        errors.push(`${wPrefix}: "workers" must be a non-empty array of valid worker objects`)
        continue
      }
      const defaultWp = parsedW.length >= 2 ? 'barrier' : 'each'
      const res = expandWorkerListWithBatchRules(parsedW, rawW, { prefix: wPrefix, defaultWakeupPolicy: defaultWp })
      if (!res.ok) {
        errors.push(...res.errors)
        continue
      }
      normalizedWorkers = res.workers
      wakeupPolicy = res.wakeupPolicy
    } else if (advanceMode === 'auto') {
      errors.push(`${wPrefix}: advanceMode="auto" requires a non-empty "workers" array`)
      continue
    } else if (!goalHint) {
      errors.push(`${wPrefix}: brain-guided wave requires a non-empty "goalHint" (or valid "workers")`)
      continue
    }

    if (hasExplicitProp(rawW, 'wakeupPolicy') && !hasWorkersProp) {
      if (typeof rawW.wakeupPolicy !== 'string' || !VALID_WAKEUP_POLICIES.has(rawW.wakeupPolicy.trim().toLowerCase())) {
        errors.push(`${wPrefix}: invalid "wakeupPolicy" ${formatDiagnosticValue(rawW.wakeupPolicy)} (allowed: each, barrier)`)
        continue
      }
      wakeupPolicy = rawW.wakeupPolicy.trim().toLowerCase()
    }

    const label = explicitLabel || `Wave ${waveIdx + 1}`
    waves.push({
      label,
      advanceMode,
      wakeupPolicy,
      goalHint,
      workers: normalizedWorkers
    })
  }
  return { ok: errors.length === 0, waves, errors }
}

function expandFreehandActionObject(obj, { nextBatchGroupId = null } = {}) {
  const empty = { actions: [], structuredErrors: [], batchErrors: [] }
  if (!obj || typeof obj !== 'object') return empty
  const rawAction = String(obj.action || '').trim().toLowerCase()
  const hasWorkersProp =
    Object.prototype.hasOwnProperty.call(obj, 'workers') &&
    obj.workers !== undefined &&
    obj.workers !== null
  const isPipelineAction = rawAction === 'dispatch_pipeline'
  const isPlannerAction = rawAction === 'dispatch_planner'
  const isBatchAction = rawAction === 'dispatch_batch' || (rawAction === 'dispatch_worker' && hasWorkersProp)

  if (isPlannerAction) {
    const errors = []
    const goal = typeof obj.goal === 'string' && obj.goal.trim()
      ? obj.goal.trim()
      : typeof obj.brief === 'string' && obj.brief.trim()
        ? obj.brief.trim()
        : ''
    if (!goal) {
      errors.push('dispatch_planner: missing required non-empty "goal"')
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    const title = (typeof obj.title === 'string' ? obj.title : typeof obj.label === 'string' ? obj.label : '').trim() || '独立规划方案'
    const constraints = Array.isArray(obj.constraints)
      ? obj.constraints.map((c) => String(c ?? '').trim()).filter(Boolean).slice(0, 12)
      : []
    const effortRaw = typeof obj.effort === 'string' ? obj.effort.trim().toLowerCase() : 'high'
    const effort = VALID_WORKER_EFFORTS.has(effortRaw) ? effortRaw : 'high'
    const agent = typeof obj.agent === 'string' && obj.agent.trim() ? obj.agent.trim() : 'auto'
    const planReview = obj.planReview === undefined ? true : parseBoolParam(obj.planReview)
    const planId = generateExecutionPlanId()
    const outputFile = `exec-${planId}.md`
    const brief = buildPlannerWorkerBrief({ planId, goal, title, constraints })
    const plannerSpec = { planId, goal, title, constraints, planReview, effort, agent, outputFile }
    return {
      actions: [
        {
          action: 'dispatch_worker',
          role: 'architect',
          mode: 'plan',
          effort,
          label: `规划方案：${title}`.slice(0, 64),
          brief,
          agent,
          subagents: 'auto',
          outputFile,
          _plannerSpec: plannerSpec
        }
      ],
      structuredErrors: [],
      batchErrors: []
    }
  }

  if (isPipelineAction) {
    const errors = []
    if (!Array.isArray(obj.waves) || obj.waves.length === 0) {
      errors.push('dispatch_pipeline: "waves" must be a non-empty array')
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    if (obj.waves.length > MAX_PIPELINE_WAVES) {
      errors.push(`dispatch_pipeline: waves count (${obj.waves.length}) exceeds maximum of ${MAX_PIPELINE_WAVES}`)
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    const rawWave0 = obj.waves[0]
    if (!rawWave0 || typeof rawWave0 !== 'object' || Array.isArray(rawWave0)) {
      errors.push('dispatch_pipeline: waves[0] must be a JSON object')
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    for (const topKey of ['title', 'label']) {
      if (hasExplicitProp(obj, topKey) && typeof obj[topKey] !== 'string') {
        errors.push(`dispatch_pipeline: "${topKey}" must be a string (got ${formatDiagnosticValue(obj[topKey])})`)
      }
    }
    const w0Meta = validateRawWaveMetadata(rawWave0, { prefix: 'dispatch_pipeline: waves[0]' })
    if (!w0Meta.ok) {
      errors.push(...w0Meta.errors)
    }
    const rawW0Workers = parseWorkersArray(rawWave0.workers)
    const defaultW0Policy = Array.isArray(rawW0Workers) && rawW0Workers.length >= 2 ? 'barrier' : 'each'
    const w0Res = expandWorkerListWithBatchRules(rawW0Workers, rawWave0, {
      prefix: 'dispatch_pipeline: waves[0]',
      defaultWakeupPolicy: defaultW0Policy
    })
    if (!w0Res.ok) {
      errors.push(...w0Res.errors)
    }

    const subRes =
      obj.waves.length > 1
        ? validateSubsequentPipelineWaves(obj.waves.slice(1), { prefix: 'dispatch_pipeline', startIndex: 1 })
        : { ok: true, waves: [], errors: [] }
    if (!subRes.ok) {
      errors.push(...subRes.errors)
    }
    if (errors.length > 0) {
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }

    const wave0Entry = {
      label: w0Meta.explicitLabel || 'Wave 1',
      advanceMode: 'auto',
      wakeupPolicy: w0Res.wakeupPolicy,
      goalHint: w0Meta.goalHint,
      workers: w0Res.workers
    }
    const topTitle = (typeof obj.title === 'string' ? obj.title : typeof obj.label === 'string' ? obj.label : '').trim()
    const pipelinePlan = {
      title: topTitle || wave0Entry.label || '多波次流水线',
      waves: [wave0Entry, ...subRes.waves]
    }
    const batchSize = w0Res.workers.length
    const batchGroupId = typeof nextBatchGroupId === 'function' ? nextBatchGroupId() : 'bg_0'
    const tagged = w0Res.workers.map((w, idx) => ({
      ...w,
      _batchSize: batchSize,
      _batchIndex: idx,
      _batchGroupId: batchGroupId,
      ...(w0Res.wakeupPolicy === 'barrier' ? { _wakeupPolicy: 'barrier' } : {}),
      ...(idx === 0 ? { _pipelinePlan: pipelinePlan } : {})
    }))
    return { actions: tagged, structuredErrors: [], batchErrors: [] }
  }

  if (isBatchAction) {
    const rawWorkers = parseWorkersArray(obj.workers)
    if (!rawWorkers) {
      const err = `${rawAction}: "workers" must be a non-empty array`
      return { actions: [], structuredErrors: [err], batchErrors: [err] }
    }
    const batchRes = expandWorkerListWithBatchRules(rawWorkers, obj, {
      prefix: rawAction,
      defaultWakeupPolicy: 'each'
    })
    const errors = [...batchRes.errors]

    let pipelinePlan = null
    if (hasExplicitProp(obj, 'nextWaves') && obj.nextWaves !== null) {
      if (!Array.isArray(obj.nextWaves) || obj.nextWaves.length === 0) {
        errors.push(`${rawAction}: "nextWaves" must be a non-empty array when provided`)
      } else if (obj.nextWaves.length + 1 > MAX_PIPELINE_WAVES) {
        errors.push(`${rawAction}: total waves (${obj.nextWaves.length + 1}) exceeds maximum of ${MAX_PIPELINE_WAVES}`)
      } else {
        const subRes = validateSubsequentPipelineWaves(obj.nextWaves, { prefix: rawAction, startIndex: 1 })
        if (!subRes.ok) {
          errors.push(...subRes.errors)
        } else if (batchRes.ok) {
          pipelinePlan = {
            title: String(obj.title || obj.label || '多波次任务').trim() || '多波次任务',
            waves: [
              {
                label: String(obj.label || 'Wave 1').trim() || 'Wave 1',
                advanceMode: 'auto',
                wakeupPolicy: batchRes.wakeupPolicy,
                goalHint: '',
                workers: batchRes.workers
              },
              ...subRes.waves
            ]
          }
        }
      }
    }

    if (errors.length > 0) {
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }

    const batchSize = batchRes.workers.length
    const batchGroupId = typeof nextBatchGroupId === 'function' ? nextBatchGroupId() : 'bg_0'
    const tagged = batchRes.workers.map((w, idx) => ({
      ...w,
      _batchSize: batchSize,
      _batchIndex: idx,
      _batchGroupId: batchGroupId,
      ...(batchRes.wakeupPolicy === 'barrier' ? { _wakeupPolicy: 'barrier' } : {}),
      ...(pipelinePlan && idx === 0 ? { _pipelinePlan: pipelinePlan } : {})
    }))
    return { actions: tagged, structuredErrors: [], batchErrors: [] }
  }

  if (rawAction === 'dispatch_worker') {
    const check = validateDispatchWorkerFields(obj, { requireBrief: true, prefix: 'dispatch_worker' })
    if (!check.ok) {
      return { actions: [], structuredErrors: check.errors, batchErrors: [] }
    }
    const normalized = normalizeFreehandActionObject(obj)
    return normalized ? { actions: [normalized], structuredErrors: [], batchErrors: [] } : empty
  }

  const normalized = normalizeFreehandActionObject(obj)
  return normalized ? { actions: [normalized], structuredErrors: [], batchErrors: [] } : empty
}

function tagParallelWorkerBatch(actions) {
  const workerIndices = []
  for (let i = 0; i < actions.length; i += 1) {
    if (actions[i]?.action === 'dispatch_worker') workerIndices.push(i)
  }
  if (workerIndices.length <= 1) return actions
  const total = workerIndices.length
  const orderByIndex = new Map(workerIndices.map((actionIdx, order) => [actionIdx, order]))
  return actions.map((act, idx) => {
    if (act?.action !== 'dispatch_worker') return act
    return {
      ...act,
      _batchSize: total,
      _batchIndex: orderByIndex.get(idx) ?? 0,
      ...(act._batchGroupId !== undefined ? { _batchGroupId: act._batchGroupId } : {})
    }
  })
}

/**
 * Parse one or more DeepSeek-1214 native DSML (`<｜DSML｜invoke name="...">...`)
 * or generic XML `<invoke name="...">` tool calls across all 6 Pure Dispatcher v2
 * primitives plus legacy `bash`/`shell`/`run_shell`.
 */
function parseDsmlToolCalls(txt) {
  const invokeRe =
    /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s+name=["']?([a-zA-Z0-9_-]+)["']?[^>]*>([\s\S]*?)<\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s*>/gi
  const results = []
  const structuredErrors = []
  const batchErrors = []
  let batchGroupCounter = 0
  const nextBatchGroupId = () => `bg_${batchGroupCounter++}`
  let invokeMatch
  while ((invokeMatch = invokeRe.exec(txt)) !== null) {
    let fnName = String(invokeMatch[1] || '').trim().toLowerCase()
    const body = invokeMatch[2] || ''
    // Handle DeepSeek-1214 mutated DSML: `<invoke name="action" string="true">bash</parameter>`
    if (fnName === 'action') {
      const lead = body.match(/^\s*([a-zA-Z0-9_-]+)\s*<\s*\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:parameter|invoke)\s*>/i)
      if (lead?.[1]) {
        fnName = lead[1].trim().toLowerCase()
      }
    }
    const params = {}
    const paramRe =
      /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?parameter\s+name=["']?([a-zA-Z0-9_-]+)["']?[^>]*>([\s\S]*?)<\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?parameter\s*>/gi
    let m
    while ((m = paramRe.exec(body)) !== null) {
      params[m[1]] = unescapeXmlEntities(m[2]).trim()
    }
    if (fnName === 'action' && typeof params.action === 'string' && params.action.trim()) {
      fnName = params.action.trim().toLowerCase()
    }
    if (fnName === 'shell' || fnName === 'run_shell') fnName = 'bash'
    if (params.memoryProposals && typeof params.memoryProposals === 'string') {
      try {
        params.memoryProposals = JSON.parse(params.memoryProposals)
      } catch {
        // leave raw
      }
    }
    if (params.workers && typeof params.workers === 'string') {
      try {
        params.workers = JSON.parse(params.workers)
      } catch {
        // leave raw
      }
    }
    if (params.skills && typeof params.skills === 'string') {
      try {
        params.skills = JSON.parse(params.skills)
      } catch {
        // leave raw
      }
    }
    if (params.mcps && typeof params.mcps === 'string') {
      try {
        params.mcps = JSON.parse(params.mcps)
      } catch {
        // leave raw
      }
    }
    const expanded = expandFreehandActionObject({ ...params, action: fnName }, { nextBatchGroupId })
    if (expanded.structuredErrors.length > 0) structuredErrors.push(...expanded.structuredErrors)
    if (expanded.batchErrors.length > 0) batchErrors.push(...expanded.batchErrors)
    if (expanded.actions.length > 0) results.push(...expanded.actions)
  }
  if (structuredErrors.length > 0) {
    return attachParseDiagnostics([], structuredErrors, batchErrors)
  }
  return attachParseDiagnostics(tagParallelWorkerBatch(results), [], [])
}

/**
 * Extract all balanced top-level JSON objects from text (supports back-to-back NDJSON
 * tool calls, JSON arrays of objects, and multiple fenced ```json blocks).
 */
export function extractTopLevelJsonObjects(rawText) {
  const src = String(rawText || '')
  const objects = []
  let depth = 0
  let inString = false
  let escape = false
  let start = -1

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"' && depth > 0) {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          const slice = src.slice(start, i + 1)
          try {
            const parsed = JSON.parse(slice)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              objects.push(parsed)
            }
          } catch {
            // ignore malformed fragment and continue scanning
          }
          start = -1
        }
      }
    }
  }
  return objects
}

/**
 * Parse one or more Freehand step decisions (supports all 6 Pure Dispatcher v2 primitives,
 * legacy `bash`, back-to-back NDJSON multi-action calls, JSON arrays, DeepSeek DSML XML
 * tool calls, and natural prose fallback).
 */
export function parseFreehandActions(rawText) {
  const txt = String(rawText || '').trim()
  if (!txt) return attachParseDiagnostics([], [], [])

  // 1. DeepSeek-1214 native DSML / XML invoke tool calls
  if (txt.includes('DSML') || /<invoke\s+name=/i.test(txt)) {
    const dsmlCalls = parseDsmlToolCalls(txt)
    if (dsmlCalls.length > 0 || dsmlCalls.structuredErrors?.length > 0) return dsmlCalls
  }

  // 2. Balanced JSON objects (handles single object, back-to-back objects, JSON arrays, fenced blocks, dispatch_batch)
  const objs = extractTopLevelJsonObjects(txt)
  const collectedActions = []
  const structuredErrors = []
  const batchErrors = []
  let batchGroupCounter = 0
  const nextBatchGroupId = () => `bg_${batchGroupCounter++}`
  for (const obj of objs) {
    const expanded = expandFreehandActionObject(obj, { nextBatchGroupId })
    if (expanded.structuredErrors.length > 0) structuredErrors.push(...expanded.structuredErrors)
    if (expanded.batchErrors.length > 0) batchErrors.push(...expanded.batchErrors)
    if (expanded.actions.length > 0) collectedActions.push(...expanded.actions)
  }
  if (structuredErrors.length > 0) {
    return attachParseDiagnostics([], structuredErrors, batchErrors)
  }
  const actions = tagParallelWorkerBatch(collectedActions)
  if (actions.length > 0) return attachParseDiagnostics(actions, [], [])

  // 2b. Unwrap {"action":"reply","content":"..."} when strict JSON.parse failed due to literal
  // unescaped newlines or max_tokens truncation (never leak raw protocol JSON to the user).
  if (/"action"\s*:\s*"reply"/.test(txt) && /"content"\s*:\s*"/.test(txt)) {
    const partial = extractPartialReplyStream(txt)
    if (partial?.phase === 'reply' && partial.content && partial.content.trim()) {
      return attachParseDiagnostics([{ action: 'reply', content: partial.content.trim() }], [], [])
    }
  }

  // 3. Natural prose fallback (never swallow malformed protocol JSON or leaked DSML/XML as a finished reply)
  if (
    !txt.startsWith('{') &&
    !txt.startsWith('[') &&
    !/"action"\s*:\s*"(?:dispatch_worker|dispatch_batch|dispatch_pipeline|dispatch_planner|dispatch_fleet|board|memory|bash|ask|reply)"/.test(txt) &&
    !looksLikeMalformedProtocolOutput(txt)
  ) {
    return attachParseDiagnostics([{ action: 'reply', content: txt }], [], [])
  }
  return attachParseDiagnostics([], [], [])
}

/**
 * Parse a single Freehand step decision (backward-compatible wrapper around parseFreehandActions).
 */
export function parseFreehandAction(rawText) {
  const actions = parseFreehandActions(rawText)
  return actions.length > 0 ? actions[0] : null
}

/**
 * Parse live worker identity & failover announcements emitted by `bin/sa-worker` on stderr.
 * Handles parenthesized agent labels like `智谱 GLM (ZCode)` and `MiniMax (原生)` cleanly.
 */
export function parseSaWorkerMetadata(rawText) {
  const txt = stripAnsi(String(rawText || ''))
  if (!txt) return null
  let agentId = null
  let agentLabel = null
  let vendor = null
  let execMode = null
  let effort = null
  let modelUsed = null
  let modelProvider = null
  let modelSource = null
  let modelIsDefault = false
  let contextPreset = null
  let maxSubagents = null
  let failoverNote = null
  let failoverFromAgentId = null
  let failoverToAgentId = null
  let failoverToAgentLabel = null
  let failoverReason = null
  let savedOutputPath = null

  const lookupVendorForAgentId = (aid) => {
    const clean = String(aid || '').trim().toLowerCase()
    if (!clean) return null
    const hit = SUPER_AGENT_ROSTER.find(
      (a) =>
        String(a.id || '').toLowerCase() === clean ||
        String(a.orcaAgent || '').toLowerCase() === clean
    )
    return hit?.vendor || null
  }

  const agentRe = /\[sa-worker\]\s+agent=([^\s(]+)\s+\((.+)\)\s*$/gm
  let agentMatch = null
  let m
  while ((m = agentRe.exec(txt)) !== null) agentMatch = m
  if (agentMatch) {
    agentId = agentMatch[1].trim()
    const body = agentMatch[2].trim()
    const parts = body.split(/,\s*(?=[a-zA-Z]+=)/).map((s) => s.trim()).filter(Boolean)
    agentLabel = parts[0] || agentId
    for (const p of parts.slice(1)) {
      const kv = p.match(/^([a-zA-Z]+)=(.+)$/)
      if (!kv) continue
      const [, k, rawValue] = kv
      const v = rawValue.trim()
      if (k === 'vendor') vendor = v
      else if (k === 'mode') execMode = v
      else if (k === 'effort') effort = v
      else if (k === 'model') {
        modelUsed = v
        modelIsDefault = /[·•]默认$/u.test(v)
      } else if (k === 'provider') modelProvider = v
      else if (k === 'context') contextPreset = v
      else if (k === 'subagents') {
        const parsedSub = Number(v)
        if (Number.isFinite(parsedSub) && parsedSub >= 0) maxSubagents = Math.floor(parsedSub)
      }
    }
  }
  const tailAfterAgent = agentMatch ? txt.slice(agentMatch.index) : txt
  const initModelMatch = tailAfterAgent.match(/模型已就绪:\s*([a-zA-Z0-9._:/-]+)/)
  if (initModelMatch && (!modelUsed || modelIsDefault)) {
    modelUsed = initModelMatch[1].trim()
    modelIsDefault = false
    modelSource = 'cli-init'
  }

  const failoverRe = /\[sa-worker\]\s+failover:\s*([^\n]+?)\s*->\s*([^\s(]+)\s+\((.+)\)\s*$/gm
  let failoverMatch = null
  let fm
  while ((fm = failoverRe.exec(txt)) !== null) failoverMatch = fm
  if (failoverMatch) {
    const rawFailPrefix = failoverMatch[1].trim()
    failoverToAgentId = failoverMatch[2].trim()
    failoverToAgentLabel = failoverMatch[3].trim()
    failoverNote = `${rawFailPrefix} → ${failoverToAgentLabel}`
    const fromM = rawFailPrefix.match(/^([a-zA-Z0-9._-]+)\s+failed(?:\s*\((.*)\))?$/i)
    if (fromM) {
      failoverFromAgentId = fromM[1].trim()
      failoverReason = (fromM[2] || '').trim()
    }
    const isStaleFailedAgentMatch = Boolean(
      agentMatch &&
        failoverFromAgentId &&
        String(agentId || '').trim().toLowerCase() === failoverFromAgentId.toLowerCase()
    )
    if (!agentMatch || agentMatch.index < failoverMatch.index || isStaleFailedAgentMatch) {
      agentId = failoverToAgentId
      agentLabel = failoverToAgentLabel
      vendor = lookupVendorForAgentId(failoverToAgentId)
      modelUsed = null
      modelProvider = null
      modelSource = null
      modelIsDefault = false
    }
  }

  const runtimeRe = /\[sa-worker\]\s+runtime:\s*([^\r\n]+)/g
  let runtimeMatch = null
  let rm
  while ((rm = runtimeRe.exec(txt)) !== null) runtimeMatch = rm
  if (runtimeMatch && (!agentMatch || runtimeMatch.index > agentMatch.index) && (!failoverMatch || runtimeMatch.index > failoverMatch.index)) {
    const fields = Object.fromEntries(
      runtimeMatch[1].split(',').map((part) => part.trim().split(/=(.*)/s).slice(0, 2)).filter((pair) => pair.length === 2)
    )
    if (fields.model) {
      modelUsed = fields.model.trim()
      modelProvider = fields.provider?.trim() || null
      modelSource = fields.source?.trim() || 'runtime'
      modelIsDefault = false
    }
  }

  const savedMatch = txt.match(/\[sa-worker\]\s+saved_output=([^\r\n]+)/)
  if (savedMatch) savedOutputPath = savedMatch[1].trim()
  if (!agentId && !failoverNote && !modelUsed && !modelProvider && !savedOutputPath) return null
  return {
    agentId,
    agentLabel,
    vendor,
    execMode,
    effort,
    modelUsed,
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(modelIsDefault ? { modelIsDefault } : {}),
    ...(contextPreset ? { contextPreset } : {}),
    ...(maxSubagents !== null ? { maxSubagents } : {}),
    failoverNote,
    ...(failoverFromAgentId ? { failoverFromAgentId } : {}),
    ...(failoverToAgentId ? { failoverToAgentId } : {}),
    ...(failoverToAgentLabel ? { failoverToAgentLabel } : {}),
    ...(failoverReason ? { failoverReason } : {}),
    ...(savedOutputPath ? { savedOutputPath } : {})
  }
}

/**
 * Structured Chinese/English review verdict parser.
 * Recognizes `VERDICT: APPROVE|CHANGES_REQUESTED|REJECT`, bold/standalone verdict tokens,
 * and Chinese structured headings (`总体结论` / `审阅结论` / `终审结论` + `通过` / `需修改` / `打回`).
 */
export function extractReviewVerdict(text) {
  const raw = String(text || '').trim()
  if (!raw) return 'unknown'
  const normalized = raw.replace(/[*`]+/g, '')

  const explicitVerdictRe =
    /(?:\bVERDICT|总体结论|综合结论|审阅结论|终审结论|评审结论|复核结论|结论)\s*[:：\n\r\s]{1,12}(CHANGES_REQUESTED|REQUEST_CHANGES|REJECTED|REJECT|APPROVE_WITH_NITS|APPROVED|APPROVE|LGTM|PASSED|PASS|FAILED|FAIL)\b/gi
  let explicitMatch = null
  let em
  while ((em = explicitVerdictRe.exec(normalized)) !== null) explicitMatch = em
  if (explicitMatch?.[1]) {
    const tok = explicitMatch[1].toUpperCase()
    if (tok === 'REJECT' || tok === 'REJECTED') return 'rejected'
    if (tok === 'CHANGES_REQUESTED' || tok === 'REQUEST_CHANGES' || tok === 'FAIL' || tok === 'FAILED') {
      return 'changes_requested'
    }
    if (tok === 'APPROVE' || tok === 'APPROVED' || tok === 'APPROVE_WITH_NITS' || tok === 'LGTM' || tok === 'PASS' || tok === 'PASSED') {
      return 'approved'
    }
  }

  const boldTokenRe = /\*\*\s*(CHANGES_REQUESTED|REQUEST_CHANGES|REJECTED|REJECT|APPROVE_WITH_NITS|APPROVED|APPROVE)\s*\*\*/gi
  let boldMatch = null
  let bm
  while ((bm = boldTokenRe.exec(raw)) !== null) boldMatch = bm
  if (boldMatch?.[1]) {
    const tok = boldMatch[1].toUpperCase()
    if (tok === 'REJECT' || tok === 'REJECTED') return 'rejected'
    if (tok === 'CHANGES_REQUESTED' || tok === 'REQUEST_CHANGES') return 'changes_requested'
    return 'approved'
  }
  if (/^\s*(REJECT|REJECTED)\s*[。.,!！]?\s*$/im.test(normalized)) return 'rejected'
  if (/^\s*(CHANGES_REQUESTED|REQUEST_CHANGES)\s*[。.,!！]?\s*$/im.test(normalized)) return 'changes_requested'
  if (/^\s*(APPROVE_WITH_NITS|APPROVE|APPROVED|LGTM)\s*[。.,!！]?\s*$/im.test(normalized)) return 'approved'

  const zhHeadingRe = /(?:^|\n)\s*(?:#{1,4}\s*)?(?:总体结论|综合结论|审阅结论|终审结论|评审结论|复核结论|审查结论|结论)\s*[:：\n\r]?([^\n]{0,120}(?:\n[^\n]{0,120})?)/gi
  let zhMatch = null
  let zm
  while ((zm = zhHeadingRe.exec(normalized)) !== null) zhMatch = zm
  if (zhMatch?.[1]) {
    const snippet = zhMatch[1]
    if (/(?:打回|驳回|拒绝合并|拒绝合入|不予通过|严禁合入)/.test(snippet)) return 'rejected'
    if (/(?:需修改|需要修改|需整改|需回炉|建议修改|有条件通过|暂不通过|未通过|不通过|存在阻塞)/.test(snippet)) {
      return 'changes_requested'
    }
    if (/(?:(?<![未不暂])通过|批准|建议合入|可合入|准予合入|验收通过|审阅通过|复核通过)/.test(snippet)) {
      return 'approved'
    }
  }

  if (/(?:打回重写|驳回合并|拒绝合并|reject(?:ed)?\s+pr)/i.test(normalized)) return 'rejected'
  if (/(changes[_ ]+requested|request[_ ]+changes|blocking\s+issue|not\s+approved|需回炉|需修改|未通过|存在阻塞)/i.test(normalized)) {
    return 'changes_requested'
  }
  if (/(^|\s)(lgtm|approve_with_nits|approved)(\s|$|[.,!。])|(复核通过|验收通过|审查通过|审阅通过|全部测试通过)/i.test(normalized)) {
    return 'approved'
  }
  return 'unknown'
}

/**
 * DSH Worker Computer live trace parser:
 * converts headless CLI progress lines into concise structured trace steps
 * (`read` / `edit` / `bash` / `mcp` / `tool` / `test` / `meta` / `warn` / `verdict`).
 */
export function extractStructuredTraceEvents(rawText, { maxEvents = 50 } = {}) {
  const txt = stripAnsi(String(rawText || ''))
  if (!txt) return []
  const events = []
  const seen = new Set()
  const isFragmentSpam = (s) => {
    const body = String(s || '').replace(/\s+/g, ' ').trim()
    if (!body || body.length < 4) return true
    if (/^[\d\s.,;:!?'"`~()[\]{}<>/\\|_+=-]{1,6}$/.test(body)) return true
    return false
  }
  const push = (kind, label, detail) => {
    const cleanDetail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (isFragmentSpam(cleanDetail)) return
    const key = `${kind}|${cleanDetail}`
    if (seen.has(key)) return
    seen.add(key)
    events.push({ kind, label, detail: cleanDetail, ts: Date.now() })
  }

  const classifyToolName = (toolName) => {
    const t = String(toolName || '').trim().toLowerCase()
    if (!t || t === 'tool') return { kind: 'tool', label: '工具' }
    if (/^(?:read|glob|grep|rg|search|find|ls|list|view|cat|fetch|web)/.test(t)) {
      return { kind: 'read', label: '读文件' }
    }
    if (/^(?:edit|write|patch|apply_patch|replace|create|multi_edit|notebook)/.test(t)) {
      return { kind: 'edit', label: '改代码' }
    }
    if (/^(?:bash|shell|exec|run|terminal|command|cmd)/.test(t)) {
      return { kind: 'bash', label: '终端' }
    }
    if (/^mcp/.test(t) || t.includes('mcp')) {
      return { kind: 'mcp', label: 'MCP' }
    }
    return { kind: 'tool', label: '工具' }
  }

  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^\[sa-worker:progress\]\s*/i, '').trim()
    if (!line || line.length < 4) continue
    if (/^思考中[:：]?\s*/.test(line)) continue
    if (/^\[sa-worker\]\s+failover:/i.test(line)) {
      push('warn', '换厂容灾', line.replace(/^\[sa-worker\]\s+failover:\s*/i, ''))
    } else if (/^\[sa-worker\]\s+cooldown:/i.test(line)) {
      push('warn', '厂商冷却', line.replace(/^\[sa-worker\]\s+cooldown:\s*/i, ''))
    } else if (/^\[sa-worker\]\s+runtime:/i.test(line)) {
      push('meta', '运行模型', line.replace(/^\[sa-worker\]\s+runtime:\s*/i, ''))
    } else if (/^\[sa-worker\]\s+agent=/i.test(line)) {
      push('meta', '已派发', line.replace(/^\[sa-worker\]\s+/i, ''))
    } else if (/^VERDICT:\s*(APPROVE|CHANGES_REQUESTED|REJECT)/i.test(line)) {
      push('verdict', '跨厂审阅', line)
    } else if (/^🔌\s*MCP\b/i.test(line)) {
      push('mcp', 'MCP', line.replace(/^🔌\s*MCP[:：\s]*/i, ''))
    } else if (/^⚡\s*Bash[:：\s]/i.test(line)) {
      push('bash', '终端', line.replace(/^⚡\s*Bash[:：\s]+/i, ''))
    } else if (/^📖\s*Read[:：\s]/i.test(line)) {
      push('read', '读文件', line.replace(/^📖\s*Read[:：\s]+/i, ''))
    } else if (/^✏️\s*Edit[:：\s]/i.test(line)) {
      push('edit', '改代码', line.replace(/^✏️\s*Edit[:：\s]+/i, ''))
    } else if (/^执行命令[:：\s]/i.test(line)) {
      push('bash', '终端', line.replace(/^执行命令[:：\s]+/i, ''))
    } else if (/^调用工具\s+([^\s:：]+)(?:[:：\s]+(.*))?$/i.test(line)) {
      const tm = line.match(/^调用工具\s+([^\s:：]+)(?:[:：\s]+(.*))?$/i)
      const toolName = tm?.[1] || ''
      const rest = (tm?.[2] || '').trim()
      if (toolName.toLowerCase() === 'tool' && !rest) continue
      const cls = classifyToolName(toolName)
      push(cls.kind, cls.label, rest ? `${toolName}: ${rest}` : toolName)
    } else if (/^调用\s+([^\s:：]+)\s*[:：]\s*(.+)$/i.test(line)) {
      const tm = line.match(/^调用\s+([^\s:：]+)\s*[:：]\s*(.+)$/i)
      const toolName = tm?.[1] || ''
      const rest = (tm?.[2] || '').trim()
      const cls = classifyToolName(toolName)
      push(cls.kind, cls.label, `${toolName}: ${rest}`)
    } else if (/^(?:📖|读取|读文件|Read\b|Glob\b|Grep\b|搜索|检索)[:：\s]/i.test(line)) {
      push('read', '读文件', line.replace(/^(?:📖|读取|读文件|Read|Glob|Grep|搜索|检索)[:：\s]+/i, ''))
    } else if (/^(?:✏️|✎|编辑|写入|修改|Edit\b|Write\b|Patch\b|apply_patch)[:：\s]/i.test(line)) {
      push('edit', '改代码', line.replace(/^(?:✏️|✎|编辑|写入|修改|Edit|Write|Patch|apply_patch)[:：\s]+/i, ''))
    } else if (/^(?:⚡|💻|执行|运行|Bash\b|Shell\b|\$)\s+/i.test(line)) {
      push('bash', '终端', line.replace(/^(?:⚡|💻|执行|运行|Bash|Shell|\$)[:：\s]+/i, ''))
    } else if (/ℹ\s+pass\s+[1-9]\d*|(?:\b[1-9]\d*\s+passed\b)|(?:^ok\s+\S+\s+\d)/i.test(line)) {
      push('test', '测试通过', line)
    }
    if (events.length >= maxEvents) break
  }
  return events
}

/**
 * Compute mutually-exclusive DSH Super-Agent Ticket Stage:
 *   1. needs_answer  2. needs_review  3. blocked  4. working  5. idle  6. empty
 */
export function computeTicketStage(thread, { isRunning = false, runningJobCount = 0 } = {}) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  if (msgs.length === 0) {
    return {
      code: 'empty',
      group: 'empty',
      label: '新工单',
      tone: 'neutral',
      actionHint: '',
      activeAgentId: null,
      activeAgentLabel: null,
      activeAgentVendor: null
    }
  }
  const lastAsst = [...msgs].reverse().find((m) => m?.role === 'assistant') || null
  const delegations = Array.isArray(lastAsst?.delegations) ? lastAsst.delegations : []
  const workingDelegation = [...delegations].reverse().find((d) => d?.status === 'working') || delegations.at(-1) || null
  const agentInfo = {
    activeAgentId: workingDelegation?.agentId || null,
    activeAgentLabel: workingDelegation?.agentLabel || null,
    activeAgentVendor: workingDelegation?.vendor || null
  }
  const bgCount = Math.max(0, Number(runningJobCount || 0))
  const pendingDispatchMsg =
    [...msgs]
      .reverse()
      .find(
        (m) =>
          m?.role === 'assistant' &&
          (m.status === 'awaiting_dispatch' ||
            (m.dispatchApproval && !m.dispatchApproval.resolvedAt && (!m.dispatchApproval.status || m.dispatchApproval.status === 'pending')))
      ) || null
  const pendingAttentionMsg =
    [...msgs]
      .reverse()
      .find(
        (m) =>
          m?.role === 'assistant' &&
          (m.status === 'awaiting_answer' || (m.attention && !m.attention.answeredAt))
      ) || null
  const awaitingDispatch = Boolean(pendingDispatchMsg)
  const awaitingAnswer = Boolean(pendingAttentionMsg)

  if (awaitingDispatch) {
    const firstPending = Array.isArray(pendingDispatchMsg?.dispatchApproval?.items)
      ? pendingDispatchMsg.dispatchApproval.items[0] || null
      : null
    const pendingAgentInfo = firstPending
      ? {
          activeAgentId: firstPending.agentId || agentInfo.activeAgentId,
          activeAgentLabel: firstPending.agentLabel || firstPending.agentId || agentInfo.activeAgentLabel,
          activeAgentVendor: firstPending.vendor || agentInfo.activeAgentVendor
        }
      : agentInfo
    return {
      code: 'needs_answer',
      group: 'person',
      label: '待确认配队',
      tone: 'danger',
      actionHint: '核对预选模型、思考强度与上下文后确认派发',
      ...pendingAgentInfo
    }
  }

  if (awaitingAnswer) {
    return {
      code: 'needs_answer',
      group: 'person',
      label: '需你拍板',
      tone: 'danger',
      actionHint: pendingAttentionMsg?.attention?.question || '等待你做决策',
      ...agentInfo
    }
  }

  if (isRunning || bgCount > 0 || ['thinking', 'delegating', 'synthesizing'].includes(lastAsst?.status)) {
    const label =
      !isRunning && bgCount > 0
        ? `后台 ${bgCount} 任务运行中`
        : lastAsst?.status === 'delegating' && agentInfo.activeAgentLabel && agentInfo.activeAgentId !== 'sa-worker'
          ? `${agentInfo.activeAgentLabel} 执行中`
          : lastAsst?.status === 'synthesizing'
            ? '整理汇报中'
            : '调度中'
    return {
      code: 'working',
      group: 'working',
      label,
      tone: 'accent',
      actionHint: bgCount > 0 ? `${bgCount} 个后台 Worker 并行推进中` : '后台静默推进中',
      ...agentInfo
    }
  }

  if (lastAsst?.status === 'cancelled') {
    return {
      code: 'idle',
      group: 'idle',
      label: '已停止',
      tone: 'neutral',
      actionHint: '已手动停止，可继续追问或重跑',
      ...agentInfo
    }
  }

  if (lastAsst?.status === 'error') {
    if (lastAsst.reviewedAt) {
      return {
        code: 'idle',
        group: 'idle',
        label: '已忽略异常',
        tone: 'neutral',
        actionHint: '异常提醒已确认，可继续追问或重试',
        ...agentInfo
      }
    }
    return {
      code: 'blocked',
      group: 'person',
      label: '阻塞 · 失败',
      tone: 'danger',
      actionHint: lastAsst.error || '需要重试或补充指令',
      ...agentInfo
    }
  }

  const hasReviewableOutput = Boolean(
    lastAsst?.status === 'done' &&
    !lastAsst?.reviewedAt &&
    (lastAsst?.diffStat || delegations.some((d) => d?.reviewVerdict))
  )
  if (hasReviewableOutput) {
    return {
      code: 'needs_review',
      group: 'person',
      label: '待你审阅',
      tone: 'warn',
      actionHint: lastAsst?.diffStat ? '工作区有新改动待查看 Diff' : '跨厂审阅已完成，待确认',
      ...agentInfo
    }
  }

  return {
    code: 'idle',
    group: 'idle',
    label: '等待追问',
    tone: 'ok',
    actionHint: '本轮已交付',
    ...agentInfo
  }
}

function decodePartialJsonString(trimmed, startQuote) {
  let out = ''
  let i = startQuote + 1
  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) break
      const nxt = trimmed[i + 1]
      if (nxt === 'n') {
        out += '\n'
        i += 2
      } else if (nxt === 'r') {
        out += '\r'
        i += 2
      } else if (nxt === 't') {
        out += '\t'
        i += 2
      } else if (nxt === '"' || nxt === '\\' || nxt === '/') {
        out += nxt
        i += 2
      } else if (nxt === 'u') {
        if (i + 5 >= trimmed.length) break
        const hex = trimmed.slice(i + 2, i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 6
        } else {
          i += 2
        }
      } else {
        out += nxt
        i += 2
      }
    } else if (ch === '"') {
      break
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

/**
 * Incrementally extract readable reply text or planning status from a partially
 * streamed JSON/DSML envelope across all 6 Pure Dispatcher v2 primitives + legacy `bash`.
 */
export function extractPartialReplyStream(rawAccum) {
  const s = String(rawAccum || '')
  const trimmed = s.trimStart()
  if (!trimmed) return { phase: 'thinking', content: '' }

  // Suppress any raw DSML / XML tool-call markup anywhere in the stream
  const dsmlIdx = trimmed.search(
    /<\s*\/?\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:calls|invoke|parameter|function_calls)\b|(?:[｜|]\s*)+DSML(?:\s*[｜|])+/i
  )
  if (dsmlIdx >= 0) {
    const tail = trimmed.slice(dsmlIdx)
    const isDispatchInvoke = /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s+name=["']?(?:dispatch_worker|dispatch_batch|dispatch_pipeline|dispatch_planner|dispatch_fleet|bash|shell|run_shell|action)["']?/i.test(tail)
    return { phase: isDispatchInvoke ? 'planning_bash' : 'thinking', content: '' }
  }
  const partialDsmlIdx = trimmed.search(/<\s*(?:[｜|]+\s*(?:D(?:S(?:M(?:L)?)?)?)?|(?:\/?\s*)?(?:invoke|calls|function_calls)\b)/i)
  if (partialDsmlIdx >= 0) {
    const safePrefix = trimmed.slice(0, partialDsmlIdx).trimEnd()
    return safePrefix ? { phase: 'reply', content: safePrefix } : { phase: 'thinking', content: '' }
  }

  const looksLikeJsonFence =
    /^```(?:json)?\s*$/i.test(trimmed) ||
    /^```(?:json)?\s*\n\s*\{/i.test(trimmed) ||
    /^```(?:json)?\s*\{/i.test(trimmed)
  const looksLikeProtocolEnvelope = trimmed.startsWith('{') || looksLikeJsonFence

  if (!looksLikeProtocolEnvelope && !trimmed.startsWith('<')) {
    return { phase: 'reply', content: trimmed }
  }

  const actionMatch = trimmed.match(/"action"\s*:\s*"([a-zA-Z_]+)"/)
  const action = actionMatch ? actionMatch[1].toLowerCase() : null

  if (
    action === 'bash' ||
    action === 'dispatch_worker' ||
    action === 'dispatch_batch' ||
    action === 'dispatch_pipeline' ||
    action === 'dispatch_planner' ||
    action === 'dispatch_fleet'
  ) {
    const labelMatch = trimmed.match(/"label"\s*:\s*"((?:[^"\\]|\\.)*)"/)
    let label = ''
    if (labelMatch) {
      try { label = JSON.parse(`"${labelMatch[1]}"`) } catch { label = labelMatch[1] }
    }
    return { phase: 'planning_bash', content: label }
  }

  if (action === 'board' || action === 'memory') {
    return { phase: 'thinking', content: '' }
  }

  if (action === 'ask') {
    const qIdx = trimmed.search(/"question"\s*:\s*"/)
    if (qIdx >= 0) {
      const startQuote = trimmed.indexOf('"', trimmed.indexOf(':', qIdx))
      if (startQuote >= 0) {
        return { phase: 'asking', content: decodePartialJsonString(trimmed, startQuote) }
      }
    }
    return { phase: 'thinking', content: '' }
  }

  // Support both {"action":"reply","content":"..."} and key-reordered {"content":"...","action":"reply"},
  // while never misclassifying `memory` / `board` / `dispatch_worker` / `bash` payloads as reply prose.
  if (
    action === 'reply' ||
    (!action && /"content"\s*:\s*"/.test(trimmed) && !/"(?:command|brief|workers|op|query)"\s*:/.test(trimmed))
  ) {
    const contentIdx = trimmed.search(/"content"\s*:\s*"/)
    if (contentIdx >= 0) {
      const startQuote = trimmed.indexOf('"', trimmed.indexOf(':', contentIdx))
      if (startQuote >= 0) {
        const out = decodePartialJsonString(trimmed, startQuote)
        if (out) return { phase: 'reply', content: out }
      }
    }
  }
  return { phase: 'thinking', content: '' }
}
