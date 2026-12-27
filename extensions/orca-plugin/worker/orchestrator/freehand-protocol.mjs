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
  getBlockedFleetHosts,
  getFleetHosts,
  getLocalHostId,
  isLocalFleetHost,
  stripAnsi
} from '../runtime/index.mjs'
import {
  MAX_ADAPTIVE_TIMEOUT_SEC,
  MAX_DISPATCH_BATCH_WORKERS,
  extractPartialReplyStream,
  extractTopLevelJsonObjects,
  looksLikeMalformedProtocolOutput,
  parseFreehandAction,
  parseFreehandActions
} from './freehand-action-parser.mjs'
import {
  DEFAULT_PREFIX_EPOCH_SIZE,
  DEFAULT_PREFIX_KEEP_RECENT,
  DEFAULT_PREFIX_TRIGGER_CHARS,
  compactWithPrefixLedger,
  computeMessagesPrefixSha256,
  createPrefixLedgerState
} from './prefix-ledger.mjs'
import { SUPER_AGENT_ROSTER } from './super-agent.mjs'

export {
  MAX_ADAPTIVE_TIMEOUT_SEC,
  MAX_DISPATCH_BATCH_WORKERS,
  extractPartialReplyStream,
  extractTopLevelJsonObjects,
  looksLikeMalformedProtocolOutput,
  parseFreehandAction,
  parseFreehandActions
}

export const DEFAULT_FREEHAND_MAX_STEPS = 15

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
    `- Memory ($SA_MEMORY_FILE): ${memoryFile} | Scratch ($SA_SCRATCH_DIR): ${scratchDir} | Blackboard ($SA_BLACKBOARD_BRIEF_FILE) | CRAQ ($SA_CRAQ_MANIFEST_FILE)`,
    '- Workers (sa-worker): default `agent:"auto"`, Chinese `label`, distinct `--output-file` scratch names, `--role architect`/`dispatch_planner` for grounded planning, `subagents:"auto"|N`; parallel `build` auto-isolates worktrees.',
    '- Parallel slicing & anti-straggler (Chunk Budget <=5 files, single phase): tracer-bullet slices via `dispatch_batch` (default `wakeupPolicy:"each"`) & CRAQ manifest. NEVER bundle edit + full slow test suite + merge/push; keep `plan` read-only & forbid full test suites.',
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
    '- NEVER run raw shell commands (`git`/`ls`/`cat`/`rg`/`ps`) or `{"action":"bash"}`; use structured primitives.',
    '- Discipline: TDD (Red->Green->Refactor) for code logic, Ponytail minimalism, ECC no-tamper (no `--no-verify`, no lint/type weakening, no secrets).',
    '- Live jobs auto-inject in `[Active Background Jobs]`; never poll workers.',
    '- Quorum review: implement->2-vendor review->fix until P0=0 & P1=0; merge green PRs via `sa-pr-merge`.',
    '- Batch-Before-Ask: finish probes & in-flight jobs first; auto-resolve reversible choices (P2, report edits, test venvs, green merges). Use one consolidated `ask` (with defaults) only for irreversible ops (prod cutover, data loss, force-push, credentials).',
    '- Clean `memfw` items in `reply.memoryProposals` auto-commit; name real models (e.g. `MiniMax-M4`) & watch `[METER]`.',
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
  let orcaSessionId = null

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
  const orcaSessRe = /\[sa-worker:(?:orca-session|provenance)\]\s+(\{[^\r\n]+\})/g
  let osm
  while ((osm = orcaSessRe.exec(txt)) !== null) {
    try {
      const parsed = JSON.parse(osm[1])
      if (typeof parsed?.orcaSessionId === 'string' && parsed.orcaSessionId.trim()) {
        orcaSessionId = parsed.orcaSessionId.trim()
      }
    } catch {
      // ignore malformed JSON line
    }
  }
  if (!agentId && !failoverNote && !modelUsed && !modelProvider && !savedOutputPath && !orcaSessionId) return null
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
    ...(savedOutputPath ? { savedOutputPath } : {}),
    ...(orcaSessionId ? { orcaSessionId } : {})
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
