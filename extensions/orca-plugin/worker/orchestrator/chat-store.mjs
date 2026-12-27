/**
 * orchestrator/chat-store.mjs — Thread Persistence, IPC Transport Slimming & Storage Facade (v12.2)
 *
 * Re-exports extracted event-store & step-log modules directly with referential identity (`===`):
 *   - `./event-log-store.mjs` (append-only events.jsonl, DET-06 dedup, backfill, checkpoints, brain trace)
 *   - `./step-log-reader.mjs` (step detail/live meta-log reader, full-text log search, scratch artifact ops, step digest)
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { matchProjectForWorktreePath, readProjectBrief } from '../knowledge/index.mjs'
import {
  extractReadableOutput,
  formatModelIdentity,
  getLocalHostId,
  validateFleetHostId
} from '../runtime/index.mjs'
import {
  formatEventWorkerIdentity,
  normalizeFsPath,
  summarizeText,
  writeFileAtomicPrivate
} from './event-log-store.mjs'

export {
  appendBrainTrace,
  appendThreadEvent,
  backfillThreadEventsIfNeeded,
  buildEventCheckpointContext,
  getThreadEventsPath,
  invalidateThreadEventsCache,
  makeWorkerRuntimeDedupKey,
  normalizeFsPath,
  readThreadEvents
} from './event-log-store.mjs'

export {
  deleteScratchArtifact,
  inspectScratchDirectory,
  listScratchArtifacts,
  readScratchArtifact,
  readStepDetailFromThreads,
  searchStepLogsInThreads,
  writeStepDigest
} from './step-log-reader.mjs'

// ── Shared Storage Constants & Helpers ────────────────────────────────────────

const DEFAULT_CONDUCTOR_DIR = path.join(os.homedir(), '.conductor')
export const DEFAULT_THREADS_PATH = path.join(DEFAULT_CONDUCTOR_DIR, 'super-threads.json')
export const MAX_PERSISTED_THREADS = 30
export const MAX_PERSISTED_MSGS_PER_THREAD = 120

const DEFAULT_THREADS_BASE_DIR = path.join(DEFAULT_CONDUCTOR_DIR, 'threads')
const LEDGER_START = '<!-- SA_EVENT_LEDGER_START -->'
const LEDGER_END = '<!-- SA_EVENT_LEDGER_END -->'

const REPO_IGNORE_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.DS_Store'
])

// ── Section 1: Compact Wire-Safe IPC Transport Serializer ─────────────────────

/**
 * Compact wire-safe serializer for Orca IPC transport:
 * Orca Host caps `panels.post` pushes at 256 KiB and RPC responses at 1 MiB.
 * Keeping every snapshot <= 180 KiB (typically 35–75 KiB) eliminates silent push drops
 * and 1 MiB RPC disconnects while preserving 100% of full logs on disk via `readStepDetail`.
 */
export const MAX_TRANSPORT_SNAPSHOT_BYTES = 180 * 1024

export function toPureJson(obj) {
  return JSON.parse(JSON.stringify(obj))
}

export function slimDelegationForTransport(d, { isRecentMsg = false } = {}) {
  if (!d || typeof d !== 'object') return d
  const isWorking = d.status === 'working'
  const rawCmd = String(d.command || '')
  const rawOut = String(d.output || '')
  const traceCount = Array.isArray(d.traceEvents) ? d.traceEvents.length : Number(d.traceCount || 0)
  const changedFileCount = Array.isArray(d.changedFiles) ? d.changedFiles.length : Number(d.changedFileCount || 0)
  const out = {
    key: d.key,
    title: d.title,
    role: d.role,
    agentId: d.agentId,
    status: d.status,
    elapsedMs: Number(d.elapsedMs || 0),
    traceCount,
    changedFileCount,
    hasFullDetail: Boolean(rawCmd || rawOut || d.logPath || d.metaLogPath || d.digestPath || traceCount > 0 || changedFileCount > 0)
  }
  if (d.agentLabel && d.agentLabel !== d.agentId) out.agentLabel = d.agentLabel
  if (d.vendor) out.vendor = d.vendor
  if (d.jobId) out.jobId = d.jobId
  if (d.async) out.async = true
  if (d.startedAt) out.startedAt = d.startedAt
  if (d.finishedAt) out.finishedAt = d.finishedAt
  if (d.execMode) out.execMode = d.execMode
  if (d.effort) out.effort = d.effort
  if (d.modelUsed) out.modelUsed = d.modelUsed
  if (d.modelProvider) out.modelProvider = d.modelProvider
  if (d.modelSource) out.modelSource = d.modelSource
  if (d.contextPreset && d.contextPreset !== 'auto') out.contextPreset = d.contextPreset
  if (d.reviewVerdict) out.reviewVerdict = d.reviewVerdict
  if (d.failoverNote) out.failoverNote = String(d.failoverNote).slice(0, 180)
  if (d.error) out.error = String(d.error).slice(0, 260)
  if (d.exitCode !== undefined && d.exitCode !== null) out.exitCode = d.exitCode
  if (d.isolatedBranch) out.isolatedBranch = d.isolatedBranch
  if (d.mergeConflictBranch) out.mergeConflictBranch = d.mergeConflictBranch
  if (rawOut.length > 0) out.outputLength = rawOut.length

  // Live working pills need streaming tail, watchdog timers & recent traces; settled pills load full details on-demand via `readStepDetail`
  if (isWorking) {
    if (d.progressTail) out.progressTail = String(d.progressTail).slice(-240)
    if (d.metaLogPath) out.metaLogPath = d.metaLogPath
    if (Array.isArray(d.traceEvents) && d.traceEvents.length > 0) out.traceEvents = d.traceEvents.slice(-12)
    if (d.timeoutSec != null) out.timeoutSec = d.timeoutSec
    if (d.maxSec != null) out.maxSec = d.maxSec
    if (d.idleSec != null) out.idleSec = d.idleSec
    if (d.extendedSec) out.extendedSec = Number(d.extendedSec)
    if (d.activityState) out.activityState = d.activityState
    if (d.idleMs) out.idleMs = Number(d.idleMs)
    if (d.procCount && Number(d.procCount) > 1) out.procCount = Number(d.procCount)
  } else if (isRecentMsg && rawOut.length > 0 && !d.logPath) {
    out.output = rawOut.length > 320 ? `${rawOut.slice(0, 320)}…` : rawOut
  }
  return out
}

export function slimDispatchApprovalForTransport(ap) {
  if (!ap || typeof ap !== 'object') return ap
  const settled = Boolean(ap.resolvedAt || ap.decision || (ap.status && ap.status !== 'pending'))
  if (!settled) return ap
  return {
    id: ap.id,
    status: ap.status || ap.decision || 'resolved',
    decision: ap.decision || null,
    ...(ap.guardTriggered ? { guardTriggered: true } : {}),
    ...(ap.destructiveTriggered ? { destructiveTriggered: true } : {}),
    ...(ap.destructiveReason ? { destructiveReason: ap.destructiveReason } : {}),
    resolvedAt: ap.resolvedAt || null,
    items: (ap.items || []).map((it) => ({
      index: it.index,
      isWorker: Boolean(it.isWorker),
      label: it.label,
      role: it.role,
      agentId: it.chosen?.agentId || it.agentId,
      model: it.chosen?.model ?? it.model,
      mode: it.chosen?.mode || it.mode,
      effort: it.chosen?.effort || it.effort,
      context: it.chosen?.context || it.context,
      ...(it.guardVerdict ? { guardVerdict: it.guardVerdict } : {})
    }))
  }
}

function slimMemoryProposalForTransport(mp) {
  if (!mp || typeof mp !== 'object') return mp
  const items = Array.isArray(mp.items)
    ? mp.items.slice(0, 6).map((it) => ({
        id: it.id,
        destination: it.destination || 'memfw',
        title: String(it.title || '').slice(0, 120),
        body: String(it.body || '').slice(0, 2400),
        type: it.type || 'decision',
        privacy: it.privacy || '',
        cue: String(it.cue || '').slice(0, 220),
        evidence: String(it.evidence || '').slice(0, 420),
        skillName: String(it.skillName || '').slice(0, 64),
        domain: String(it.domain || '').slice(0, 64),
        reason: String(it.reason || '').slice(0, 180),
        source: it.source || 'agent_propose',
        recommendedAction: it.recommendedAction || 'add',
        action: it.action || 'add',
        selected: it.selected !== false,
        suggestedTargetId: it.suggestedTargetId || null,
        suggestedTargetTitle: it.suggestedTargetTitle ? String(it.suggestedTargetTitle).slice(0, 100) : null,
        similarMemories: Array.isArray(it.similarMemories)
          ? it.similarMemories.slice(0, 2).map((s) => ({
              id: String(s?.id || ''),
              title: String(s?.title || '').slice(0, 100),
              excerpt: String(s?.excerpt || '').slice(0, 140)
            }))
          : [],
        ...(it.tainted ? { tainted: true } : {}),
        ...(it.taintSeverity && it.taintSeverity !== 'none' ? { taintSeverity: String(it.taintSeverity) } : {}),
        ...(Array.isArray(it.taintReasons) && it.taintReasons.length > 0
          ? { taintReasons: it.taintReasons.slice(0, 4).map((s) => String(s || '').slice(0, 160)) }
          : {}),
        ...(it.requiresUserConfirm ? { requiresUserConfirm: true } : {}),
        ...(it.committed ? { committed: true } : {}),
        ...(it.committedMemoryId ? { committedMemoryId: String(it.committedMemoryId).slice(0, 64) } : {}),
        ...(it.committedAt ? { committedAt: it.committedAt } : {}),
        ...(it.memoryGate ? { memoryGate: it.memoryGate } : {})
      }))
    : []
  const results = Array.isArray(mp.results)
    ? mp.results.slice(0, 6).map((r) => ({
        itemId: r.itemId,
        destination: r.destination || 'memfw',
        ok: Boolean(r.ok),
        action: r.action || 'add',
        id: r.id || null,
        domain: r.domain || null,
        version: r.version || null,
        canRollback: Boolean(r.canRollback),
        supersededMemoryId: r.supersededMemoryId || null,
        title: String(r.title || '').slice(0, 120),
        type: r.type || 'decision',
        privacy: r.privacy || null,
        savedAt: r.savedAt || null,
        undoneAt: r.undoneAt || null,
        ...(r.blocked ? { blocked: true } : {}),
        ...(r.tainted ? { tainted: true } : {}),
        ...(r.taintSeverity && r.taintSeverity !== 'none' ? { taintSeverity: String(r.taintSeverity) } : {}),
        ...(r.requiresUserConfirm ? { requiresUserConfirm: true } : {}),
        ...(r.error ? { error: String(r.error).slice(0, 220) } : {}),
        ...(r.errorCode ? { errorCode: r.errorCode } : {}),
        ...(r.tombstoned ? { tombstoned: true } : {})
      }))
    : []
  return {
    id: mp.id,
    status: mp.status || 'pending',
    source: mp.source || 'agent_propose',
    defaultDomain: mp.defaultDomain || null,
    createdAt: mp.createdAt || null,
    resolvedAt: mp.resolvedAt || null,
    vaultRoot: mp.vaultRoot || null,
    ...(mp.hasTaintedItems ? { hasTaintedItems: true } : {}),
    ...(mp.autoCommitted ? { autoCommitted: true } : {}),
    ...(mp.peerReview && typeof mp.peerReview === 'object'
      ? {
          peerReview: {
            approvedCount: Number(mp.peerReview.approvedCount || 0),
            rejectedCount: Number(mp.peerReview.rejectedCount || 0),
            deferredCount: Number(mp.peerReview.deferredCount || 0),
            taintedBlockedCount: Number(mp.peerReview.taintedBlockedCount || 0),
            reviewedAt: mp.peerReview.reviewedAt || null
          }
        }
      : {}),
    ...(mp.partialCommit ? { partialCommit: true } : {}),
    ...(mp.requiresSecondConfirm ? { requiresSecondConfirm: true } : {}),
    ...(Array.isArray(mp.blockedTaintedIds) && mp.blockedTaintedIds.length > 0
      ? { blockedTaintedIds: mp.blockedTaintedIds.slice(0, 6) }
      : {}),
    items,
    results
  }
}

export function slimMessageForTransport(m, { isRecentMsg = false, contentCap = 6000 } = {}) {
  if (!m || typeof m !== 'object') return m
  const rawContent = String(m.content || '')
  const recalled =
    Array.isArray(m.recalledMemories) && m.recalledMemories.length > 0
      ? m.recalledMemories.slice(0, 4).map((r) => ({
          id: r?.id || '',
          title: String(r?.title || r?.id || '').slice(0, 96),
          layer: r?.layer || 'current',
          ...(isRecentMsg && r?.excerpt ? { excerpt: String(r.excerpt).slice(0, 140) } : {})
        }))
      : undefined
  const out = {
    id: m.id,
    role: m.role,
    content: rawContent.length > contentCap ? `${rawContent.slice(0, contentCap)}\n…[已截断，完整内容见本地记录]` : rawContent,
    createdAt: m.createdAt
  }
  if (m.status) out.status = m.status
  if (m.engine) out.engine = m.engine
  if (m.brainId) out.brainId = m.brainId
  if (m.brainLabel) out.brainLabel = m.brainLabel
  if (m.targetHost) out.targetHost = m.targetHost
  if (m.worktreePath) out.worktreePath = m.worktreePath
  if (m.worktreeName) out.worktreeName = m.worktreeName
  if (m.role === 'assistant') {
    out.intro = m.intro ? String(m.intro).slice(0, 240) : ''
    out.delegations = Array.isArray(m.delegations)
      ? m.delegations.map((d) => slimDelegationForTransport(d, { isRecentMsg }))
      : []
  } else if (Array.isArray(m.delegations) && m.delegations.length > 0) {
    out.delegations = m.delegations.map((d) => slimDelegationForTransport(d, { isRecentMsg }))
  }
  if (m.meter) out.meter = m.meter
  if (m.diffStat) out.diffStat = String(m.diffStat).slice(0, 400)
  if (m.reviewedAt) out.reviewedAt = m.reviewedAt
  if (m.error) out.error = String(m.error).slice(0, 320)
  if (m.finishedAt) out.finishedAt = m.finishedAt
  if (recalled) out.recalledMemories = recalled
  if (m.savedToMemfw) out.savedToMemfw = m.savedToMemfw
  if (m.memoryProposal) out.memoryProposal = slimMemoryProposalForTransport(m.memoryProposal)
  if (m.probeComparison) out.probeComparison = m.probeComparison
  if (m.attention) out.attention = m.attention
  if (m.dispatchApproval) out.dispatchApproval = slimDispatchApprovalForTransport(m.dispatchApproval)
  if (m.groundingCheck) out.groundingCheck = m.groundingCheck
  if (m.resumeCount) out.resumeCount = m.resumeCount
  if (m.isAsyncWakeup) out.isAsyncWakeup = true
  if (m.hostDispatchReceipt) out.hostDispatchReceipt = true
  if (m.wakeupJobId) out.wakeupJobId = m.wakeupJobId
  if (m.wakeupJobTitle) out.wakeupJobTitle = m.wakeupJobTitle
  if (m.wakeupJobStatus) out.wakeupJobStatus = m.wakeupJobStatus
  if (m.wakeupWorkerLabel) out.wakeupWorkerLabel = m.wakeupWorkerLabel
  if (m.wakeupElapsedSec !== undefined) out.wakeupElapsedSec = m.wakeupElapsedSec
  return out
}

export function slimSnapshotForTransport(snap, { maxBytes = MAX_TRANSPORT_SNAPSHOT_BYTES } = {}) {
  if (!snap || typeof snap !== 'object') return snap
  const clone = { ...snap }
  if (clone.activeThread && Array.isArray(clone.activeThread.messages)) {
    const allMsgs = clone.activeThread.messages
    const MAX_WIRE_MSGS = 48
    const omitted = Math.max(0, allMsgs.length - MAX_WIRE_MSGS)
    const kept = omitted > 0 ? allMsgs.slice(-MAX_WIRE_MSGS) : allMsgs
    clone.activeThread = {
      ...clone.activeThread,
      omittedMessageCount: omitted,
      messages: kept.map((m, i) => slimMessageForTransport(m, { isRecentMsg: i >= kept.length - 3 }))
    }
  }
  if (clone.overview && Array.isArray(clone.overview.activeWorkers)) {
    clone.overview = {
      ...clone.overview,
      activeWorkers: clone.overview.activeWorkers.slice(0, 20).map((w) => ({
        ...w,
        progressTail: String(w.progressTail || '').slice(-160)
      }))
    }
  }
  if (clone.experience && Array.isArray(clone.experience.recent)) {
    clone.experience = {
      ...clone.experience,
      recent: clone.experience.recent.slice(-15)
    }
  }

  const measure = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (measure(clone) <= maxBytes) return toPureJson(clone)

  // Progressive safety-net trim if a huge thread still exceeds budget
  if (clone.activeThread && Array.isArray(clone.activeThread.messages)) {
    const msgs = clone.activeThread.messages
    for (let i = 0; i < Math.max(0, msgs.length - 4); i += 1) {
      const m = msgs[i]
      if (m.content && m.content.length > 600) m.content = `${m.content.slice(0, 600)}…`
      if (Array.isArray(m.delegations)) {
        for (const d of m.delegations) {
          d.output = ''
          d.progressTail = ''
          d.command = String(d.command || '').slice(0, 120)
          d.traceEvents = []
        }
      }
      if (m.recalledMemories) m.recalledMemories = []
    }
    if (measure(clone) <= maxBytes) return toPureJson(clone)

    // Last resort: keep latest 14 messages + always preserve any unanswered attention
    const keepCount = Math.min(14, msgs.length)
    const droppedPrefix = msgs.slice(0, msgs.length - keepCount)
    let keptTail = msgs.slice(-keepCount)
    const hasTailAttention = keptTail.some((m) => m?.role === 'assistant' && m.attention && !m.attention.answeredAt)
    let preservedAttention = null
    if (!hasTailAttention) {
      for (let i = droppedPrefix.length - 1; i >= 0; i -= 1) {
        const m = droppedPrefix[i]
        if (m?.role === 'assistant' && m.attention && !m.attention.answeredAt) {
          preservedAttention = m
          break
        }
      }
    }
    if (preservedAttention) {
      keptTail = [preservedAttention, ...keptTail]
    }
    const dropped = msgs.length - keptTail.length
    clone.activeThread = {
      ...clone.activeThread,
      omittedMessageCount: Number(clone.activeThread.omittedMessageCount || 0) + dropped,
      messages: keptTail
    }
    if (measure(clone) <= maxBytes) return toPureJson(clone)
  }

  if (clone.experience && Array.isArray(clone.experience.recent)) {
    clone.experience = { ...clone.experience, recent: [] }
  }
  return toPureJson(clone)
}

// ── Section 2: Thread Persistence, Workspace Grounding & Job Summaries ────────

/**
 * Build a concise (<1.8KB) read-only repository grounding snapshot so the Supervisor Router
 * immediately understands what repo it is operating on without burning Step 1 blind.
 */
export function buildInstantWorkspaceBrief(worktreePath) {
  const dir = String(worktreePath || '').trim()
  if (!dir || dir === os.homedir() || !fs.existsSync(dir)) return ''
  try {
    const matched = matchProjectForWorktreePath(dir)
    if (matched?.id) {
      const cached = readProjectBrief(matched.id)
      if (cached?.content && cached.content.trim()) {
        return cached.content.trim().slice(0, 1800)
      }
    }
  } catch {
    // fall through to lightweight directory/README scan
  }
  const lines = []
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !REPO_IGNORE_ENTRIES.has(e.name) && !e.name.startsWith('.'))
      .slice(0, 28)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    if (entries.length > 0) {
      lines.push(`Top-level entries: ${entries.join(', ')}`)
    }
  } catch {
    // ignore
  }
  try {
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      if (pkg?.name || pkg?.description) {
        lines.push(`package.json: ${pkg.name || ''}${pkg.description ? ` — ${String(pkg.description).slice(0, 160)}` : ''}`)
      }
    }
  } catch {
    // ignore
  }
  for (const name of ['README.md', 'README.zh-CN.md', 'README']) {
    const rp = path.join(dir, name)
    if (fs.existsSync(rp)) {
      try {
        const head = fs
          .readFileSync(rp, 'utf8')
          .split(/\r?\n/)
          .slice(0, 24)
          .join('\n')
          .trim()
        if (head) {
          lines.push(`${name} excerpt:\n${head.slice(0, 900)}`)
        }
      } catch {
        // ignore
      }
      break
    }
  }
  return lines.join('\n').slice(0, 1800)
}

export function isConcreteWorktreeSelector(sel) {
  const clean = String(sel || '').trim()
  return Boolean(clean && clean !== 'active' && clean !== 'current')
}

export function inferLegacyAnchorWorktree(thread) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const homeDir = normalizeFsPath(os.homedir())
  let fallback = null
  for (const m of msgs) {
    if (m?.role !== 'assistant') continue
    const p = normalizeFsPath(m.worktreePath)
    if (!p) continue
    const candidate = { path: p, name: String(m.worktreeName || '').trim() }
    if (!fallback) fallback = candidate
    if (p !== homeDir && p !== '/tmp' && p !== '/private/tmp') {
      return candidate
    }
  }
  return fallback
}

export function isWorkbenchArtifactPath(filePath) {
  const clean = String(filePath || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
  if (!clean) return true
  if (clean === '.orca' || clean.startsWith('.orca/') || clean.includes('/.orca/')) return true
  if (/\.(?:superagent|memhub)$/i.test(clean)) return true
  return false
}

export function diffChangedFiles(beforeList = [], afterList = []) {
  const beforeByPath = new Map()
  for (const item of beforeList || []) {
    if (item?.path) beforeByPath.set(item.path, item)
  }
  const delta = []
  for (const item of afterList || []) {
    if (!item?.path || isWorkbenchArtifactPath(item.path)) continue
    const prev = beforeByPath.get(item.path)
    const statusChanged = !prev || prev.status !== item.status
    const mtimeAdvanced =
      prev && typeof item.mtimeMs === 'number' && typeof prev.mtimeMs === 'number' && item.mtimeMs > prev.mtimeMs + 1
    if (statusChanged || mtimeAdvanced) {
      delta.push({ status: item.status || 'M', path: item.path })
    }
  }
  return delta
}

export function mergeChangedFileLists(uncommitted = [], committed = []) {
  const byPath = new Map()
  for (const item of committed || []) {
    if (item?.path && !isWorkbenchArtifactPath(item.path)) {
      byPath.set(item.path, { status: item.status || 'M', path: item.path })
    }
  }
  for (const item of uncommitted || []) {
    if (item?.path && !isWorkbenchArtifactPath(item.path)) {
      byPath.set(item.path, { status: item.status || 'M', path: item.path })
    }
  }
  return Array.from(byPath.values()).slice(0, 60)
}

export function extractCleanThreadTitle(rawText, opts = {}) {
  const isStringOverride = typeof opts === 'string'
  const fallback = !isStringOverride && typeof opts?.fallback === 'string' ? opts.fallback : '新协作对话'
  const maxChars = !isStringOverride && Number.isFinite(Number(opts?.maxChars)) ? Number(opts.maxChars) : 36
  const explicit = isStringOverride ? opts.trim() : typeof opts?.explicitTitle === 'string' ? opts.explicitTitle.trim() : ''
  if (explicit) return explicit.slice(0, 64)

  let cleaned = String(rawText || '')
    // Strip ANSI escape sequences
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
    // Strip markdown fenced code blocks markers
    .replace(/```[a-zA-Z0-9_-]*\s*/g, ' ')
    // Strip leading slash command prefix like "/review "
    .replace(/^\s*\/[a-zA-Z0-9_-]+\s+/, '')
    // Strip leading markdown headings/quotes/bullets
    .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim()

  // Unwrap noisy boilerplate Chinese/English bracket headers like "【严格只读调研任务——...】实际需求"
  const bracketMatch = cleaned.match(/^[【\[]([^】\]]{2,80})[】\]]\s*(.*)$/)
  if (bracketMatch) {
    const inner = bracketMatch[1].trim()
    const rest = bracketMatch[2].trim()
    cleaned = rest.length >= 6 ? rest : inner
  }
  return cleaned ? cleaned.slice(0, maxChars) : fallback
}

export function formatCleanWakeupWorkerLabel(agentLabel, agentId, modelUsed) {
  const cleanAgent = String(agentLabel || agentId || 'worker').trim()
  const cleanModel = formatModelIdentity(modelUsed)
    .replace(/[·•\s]*默认$/u, '')
    .trim()
  if (!cleanModel) return cleanAgent
  if (cleanAgent.toLowerCase() === cleanModel.toLowerCase()) return cleanAgent
  return `${cleanAgent} · ${cleanModel}`
}

export function buildWakeupJobExcerpt(pill, maxChars = 360) {
  const raw = extractReadableOutput(String(pill?.output || pill?.progressTail || pill?.error || '')).trim()
  if (!raw) return ''
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[sa-worker]') && !l.startsWith('{"type":'))
    .slice(0, 5)
  const joined = lines.join('\n').trim()
  if (!joined) return ''
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
}

export function loadThreadsSync(
  storePath = DEFAULT_THREADS_PATH,
  { validateHostFn = validateFleetHostId, getLocalHostIdFn = getLocalHostId } = {}
) {
  try {
    if (fs.existsSync(storePath)) {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      if (Array.isArray(parsed)) {
        // Recover any thread left stuck in working/delegating after a crash/restart
        for (const th of parsed) {
          th.engine = 'freehand'
          try {
            th.targetHost = validateHostFn(th.targetHost || getLocalHostIdFn(), { allowAuto: true })
          } catch {
            th.targetHost = getLocalHostIdFn()
          }
          // Pin legacy unpinned threads back to their original turn-1 repository so focus changes never drift them
          if (!isConcreteWorktreeSelector(th.worktreeSelector)) {
            const anchor = inferLegacyAnchorWorktree(th)
            if (anchor?.path) {
              th.worktreeSelector = `path:${anchor.path}`
              th.worktreePath = anchor.path
              if (anchor.name) th.worktreeName = anchor.name
            }
          } else if (String(th.worktreeSelector).startsWith('path:') && !th.worktreePath) {
            th.worktreePath = normalizeFsPath(String(th.worktreeSelector).slice(5))
          }
          for (const msg of th?.messages || []) {
            if (msg.role === 'assistant' && ['thinking', 'delegating', 'synthesizing'].includes(msg.status)) {
              msg.status = 'error'
              msg.error = msg.error || '插件重启，上轮后台执行已中断（可点「重试本轮」继续）'
            }
            if (
              msg.role === 'assistant' &&
              (msg.status === 'awaiting_dispatch' || (msg.dispatchApproval && !msg.dispatchApproval.resolvedAt))
            ) {
              if (msg.dispatchApproval && !msg.dispatchApproval.resolvedAt) {
                msg.dispatchApproval.resolvedAt = Date.now()
                msg.dispatchApproval.decision = msg.dispatchApproval.decision || 'expired'
                msg.dispatchApproval.status = 'expired'
              }
              if (msg.status === 'awaiting_dispatch') {
                msg.status = 'error'
                msg.error = msg.error || '插件重启，待确认的派发方案已失效（可点「重试本轮」重新规划）'
                msg.finishedAt = msg.finishedAt || Date.now()
              }
            }
            for (const d of msg?.delegations || []) {
              if (d.status === 'working' || d.status === 'pending') {
                d.status = 'cancelled'
                d.error = d.error || '插件重启中断'
              }
            }
          }
        }
        return parsed
      }
    }
  } catch {
    // ignore corrupt file
  }
  return []
}

export function compactThreadsForDisk(
  threads,
  { maxThreads = MAX_PERSISTED_THREADS, maxMsgsPerThread = MAX_PERSISTED_MSGS_PER_THREAD } = {}
) {
  return (threads || []).slice(0, maxThreads).map((t) => {
    if (!t || !Array.isArray(t.messages)) return t
    const boundedMsgs = t.messages.length > maxMsgsPerThread ? t.messages.slice(-maxMsgsPerThread) : t.messages
    return {
      ...t,
      messages: boundedMsgs.map((m) => {
        if (!m || typeof m !== 'object') return m
        const isSettled = !['thinking', 'delegating', 'synthesizing'].includes(String(m.status || ''))
        let nextMsg = m
        // Slim recalledMemories on settled messages (drops large bodies/raw payloads that bloat super-threads.json ~40%)
        if (isSettled && Array.isArray(m.recalledMemories) && m.recalledMemories.length > 0) {
          const slimMemories = m.recalledMemories.slice(0, 6).map((rm) => {
            if (!rm || typeof rm !== 'object') return rm
            const rawSnippet = String(rm.snippet || rm.excerpt || rm.summary || rm.body || rm.content || '').trim()
            return {
              ...(rm.id ? { id: rm.id } : {}),
              ...(rm.title ? { title: String(rm.title).slice(0, 120) } : {}),
              ...(rm.type ? { type: rm.type } : {}),
              ...(rm.scope ? { scope: rm.scope } : {}),
              ...(rm.score !== undefined ? { score: rm.score } : {}),
              ...(rawSnippet ? { snippet: rawSnippet.slice(0, 140) } : {})
            }
          })
          nextMsg = { ...nextMsg, recalledMemories: slimMemories }
        }
        if (Array.isArray(m.delegations) && m.delegations.length > 0) {
          const nextDelegations = m.delegations.map((d) => {
            if (!d || d.status === 'working') return d
            let nextD = d
            // When full log is already persisted on disk, keep a crisp 1200-char inline preview in super-threads.json
            if (d.logPath && typeof d.output === 'string' && d.output.length > 1200) {
              nextD = { ...nextD, output: d.output.slice(0, 1200) }
            }
            if (Array.isArray(nextD.traceEvents) && nextD.traceEvents.length > 30) {
              nextD = { ...nextD, traceEvents: nextD.traceEvents.slice(-30) }
            }
            return nextD
          })
          nextMsg = { ...nextMsg, delegations: nextDelegations }
        }
        return nextMsg
      })
    }
  })
}

export function saveThreadsSync(threads, storePath = DEFAULT_THREADS_PATH) {
  const compact = compactThreadsForDisk(threads)
  writeFileAtomicPrivate(storePath, `${JSON.stringify(compact)}\n`)
}

export function serializeJobSummary(job) {
  const p = job.pill || {}
  const failedOver = Boolean(
    p.failoverNote || (job.act?._resolvedAgent && p.agentId && p.agentId !== job.act._resolvedAgent)
  )
  return {
    jobId: job.id,
    threadId: job.threadId,
    turnId: job.turnId,
    pillKey: job.pillKey,
    title: p.title || '后台任务',
    role: p.role || 'worker',
    agentId: p.agentId || 'sa-worker',
    agentLabel: p.agentLabel || p.agentId || 'sa-worker',
    vendor: p.vendor || '',
    modelUsed: p.modelUsed || (failedOver ? null : job.act?._resolvedModel || null),
    modelProvider: p.modelProvider || null,
    modelSource: p.modelSource || null,
    orcaSessionId: p.orcaSessionId || job.orcaSessionId || null,
    execMode: p.execMode || null,
    effort: p.effort || null,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    elapsedMs: job.finishedAt ? Math.max(0, job.finishedAt - job.startedAt) : Date.now() - job.startedAt,
    maxSec: p.maxSec || null,
    idleSec: p.idleSec || null,
    idleMs: Number(p.idleMs || 0),
    activityState: p.activityState || 'active',
    livenessLabel: p.livenessLabel || null,
    procCount: Number(p.procCount || 1),
    progressTail: String(p.progressTail || '').slice(-220),
    changedFileCount: Array.isArray(p.changedFiles) ? p.changedFiles.length : 0,
    traceCount: Array.isArray(p.traceEvents) ? p.traceEvents.length : 0,
    error: p.error ? String(p.error).slice(0, 180) : null,
    logPath: p.logPath || null,
    digestPath: p.digestPath || null,
    outputFilePath: p.outputFilePath || null,
    worktreeName: job.worktreeInfo?.displayName || ''
  }
}

export function collectThreadJobsHistory(th, runningJobs = [], limit = 24) {
  if (!th || !Array.isArray(th.messages)) return []
  const runningByKey = new Map()
  for (const j of runningJobs || []) {
    runningByKey.set(`${j.turnId}:${j.pillKey}`, serializeJobSummary(j))
  }
  const items = []
  for (let i = th.messages.length - 1; i >= 0 && items.length < limit; i -= 1) {
    const m = th.messages[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
    for (let k = m.delegations.length - 1; k >= 0 && items.length < limit; k -= 1) {
      const d = m.delegations[k]
      if (!d || (d.role !== 'worker' && d.role !== 'fleet')) continue
      const rk = `${m.id}:${d.key}`
      if (runningByKey.has(rk)) {
        items.push(runningByKey.get(rk))
        runningByKey.delete(rk)
        continue
      }
      const isLive = d.status === 'working'
      const jobEntry = {
        jobId: d.jobId || `step_${m.id}_${d.key}`,
        threadId: th.id,
        turnId: m.id,
        pillKey: d.key,
        title: d.title || '后台任务',
        role: d.role || 'worker',
        agentId: d.agentId || 'sa-worker',
        agentLabel: d.agentLabel || d.agentId || 'sa-worker',
        vendor: d.vendor || '',
        status: isLive ? 'running' : d.status || 'done',
        startedAt: d.startedAt || m.createdAt || null,
        elapsedMs: Number(d.elapsedMs || 0),
        changedFileCount: Array.isArray(d.changedFiles) ? d.changedFiles.length : 0,
        traceCount: Array.isArray(d.traceEvents) ? d.traceEvents.length : 0
      }
      if (d.modelUsed) jobEntry.modelUsed = d.modelUsed
      if (d.modelProvider) jobEntry.modelProvider = d.modelProvider
      if (d.modelSource) jobEntry.modelSource = d.modelSource
      if (d.orcaSessionId) jobEntry.orcaSessionId = d.orcaSessionId
      if (d.execMode) jobEntry.execMode = d.execMode
      if (d.effort) jobEntry.effort = d.effort
      if (d.finishedAt) jobEntry.finishedAt = d.finishedAt
      if (d.error) jobEntry.error = String(d.error).slice(0, 180)
      if (isLive) {
        if (d.maxSec) jobEntry.maxSec = d.maxSec
        if (d.idleSec) jobEntry.idleSec = d.idleSec
        if (d.idleMs) jobEntry.idleMs = Number(d.idleMs)
        if (d.activityState) jobEntry.activityState = d.activityState
        if (d.procCount && Number(d.procCount) > 1) jobEntry.procCount = Number(d.procCount)
        if (d.progressTail) jobEntry.progressTail = String(d.progressTail).slice(-180)
      }
      items.push(jobEntry)
    }
  }
  for (const rem of runningByKey.values()) items.unshift(rem)
  // Put running jobs first, then newest settled jobs
  items.sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1
    const br = b.status === 'running' ? 0 : 1
    if (ar !== br) return ar - br
    return Number(b.startedAt || 0) - Number(a.startedAt || 0)
  })
  return items.slice(0, limit)
}

export function syncThreadPinnedWorktree(thread, saSnap) {
  if (!thread) return false
  const worktrees = Array.isArray(saSnap?.worktrees) ? saSnap.worktrees : []
  const findByPath = (p) => {
    const norm = normalizeFsPath(p)
    if (!norm) return null
    return worktrees.find((w) => normalizeFsPath(w?.path) === norm) || null
  }
  let mutated = false

  // 1. Recover legacy threads that were saved with worktreeSelector === 'active'
  if (!isConcreteWorktreeSelector(thread.worktreeSelector)) {
    const anchor = inferLegacyAnchorWorktree(thread)
    if (anchor?.path) {
      const hit = findByPath(anchor.path)
      const nextSel = hit?.id ? `id:${hit.id}` : `path:${anchor.path}`
      const nextPath = hit?.path || anchor.path
      const nextName = hit?.displayName || anchor.name || ''
      if (thread.worktreeSelector !== nextSel) {
        thread.worktreeSelector = nextSel
        mutated = true
      }
      if (thread.worktreePath !== nextPath) {
        thread.worktreePath = nextPath
        mutated = true
      }
      if (nextName && thread.worktreeName !== nextName) {
        thread.worktreeName = nextName
        mutated = true
      }
    }
    return mutated
  }

  // 2. Canonicalize path:... -> id:... when the worktree is registered in Orca
  const sel = String(thread.worktreeSelector || '').trim()
  if (sel.startsWith('path:')) {
    const p = normalizeFsPath(sel.slice(5))
    const hit = findByPath(p)
    if (hit?.id) {
      const nextSel = `id:${hit.id}`
      if (thread.worktreeSelector !== nextSel) {
        thread.worktreeSelector = nextSel
        mutated = true
      }
      if (hit.path && thread.worktreePath !== hit.path) {
        thread.worktreePath = hit.path
        mutated = true
      }
      if (hit.displayName && thread.worktreeName !== hit.displayName) {
        thread.worktreeName = hit.displayName
        mutated = true
      }
    } else if (p && thread.worktreePath !== p) {
      thread.worktreePath = p
      mutated = true
    }
    return mutated
  }

  // 3. Keep id:... in sync with its path; self-heal if Orca reassigned workspace UUIDs
  if (sel.startsWith('id:')) {
    const id = sel.slice(3)
    const hit = worktrees.find((w) => w.id === id) || null
    if (hit) {
      if (hit.path && thread.worktreePath !== hit.path) {
        thread.worktreePath = hit.path
        mutated = true
      }
      if (hit.displayName && thread.worktreeName !== hit.displayName) {
        thread.worktreeName = hit.displayName
        mutated = true
      }
    } else if (thread.worktreePath) {
      const byPath = findByPath(thread.worktreePath)
      if (byPath?.id) {
        thread.worktreeSelector = `id:${byPath.id}`
        if (byPath.displayName) thread.worktreeName = byPath.displayName
        mutated = true
      } else if (worktrees.length > 0) {
        // Worktree temporarily closed in Orca: keep path:... pin rather than losing the repo
        thread.worktreeSelector = `path:${normalizeFsPath(thread.worktreePath)}`
        mutated = true
      }
    }
  }
  return mutated
}

// ── Section 3: Memory Ledger & Orphan Thread Workspace Pruning ────────────────

/**
 * Auto-record a completed step into a managed section of `memory.md` without
 * disturbing any human-written notes outside the markers.
 */
export function upsertMemoryLedgerEntry({ memoryFile, entry, maxEntries = 16 } = {}) {
  if (!memoryFile || !entry?.title) return false
  try {
    const existing = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf8') : ''
    const who = formatEventWorkerIdentity(entry)
    const sec = entry.elapsedMs ? `${Math.round(entry.elapsedMs / 1000)}s` : ''
    const repo = entry.worktreeName ? `[${entry.worktreeName}] ` : ''
    const files =
      Array.isArray(entry.changedFiles) && entry.changedFiles.length > 0
        ? ` | 改动: ${entry.changedFiles.slice(0, 4).map((f) => f.path || f).join(', ')}`
        : ''
    const digest = summarizeText(entry.summary || entry.output || '', 180)
    const line = `- ✅ ${repo}**${String(entry.title).slice(0, 90)}** (${[who, sec].filter(Boolean).join(', ')})${files}${digest ? ` — ${digest}` : ''}`

    const startIdx = existing.indexOf(LEDGER_START)
    const endIdx = existing.indexOf(LEDGER_END)
    let userBody = existing
    let ledgerLines = []

    if (startIdx >= 0 && endIdx > startIdx) {
      const before = existing.slice(0, startIdx).trimEnd()
      const after = existing.slice(endIdx + LEDGER_END.length).trimStart()
      userBody = [before, after].filter(Boolean).join('\n\n')
      const inside = existing.slice(startIdx + LEDGER_START.length, endIdx)
      ledgerLines = inside
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('- ✅ '))
    }

    ledgerLines.push(line)
    if (ledgerLines.length > maxEntries) {
      ledgerLines = ledgerLines.slice(-maxEntries)
    }

    const managedBlock = [
      LEDGER_START,
      '## 自动沉淀 · 已完成步骤账本（断点续跑依据）',
      ...ledgerLines,
      LEDGER_END
    ].join('\n')

    const next = userBody.trim() ? `${userBody.trimEnd()}\n\n${managedBlock}\n` : `${managedBlock}\n`
    writeFileAtomicPrivate(memoryFile, next, { dirMode: 0o700 })
    return true
  } catch {
    return false
  }
}

/**
 * Safely prune orphaned, empty/smoke-test thread workspace directories left behind under
 * `~/.conductor/threads/` that are no longer referenced by `super-threads.json`.
 * Strict safety gates:
 *   1. Directory name is NOT in `activeThreadIds`
 *   2. Older than `minAgeMs` (default 10 min) so in-flight threads are never touched
 *   3. `events.jsonl` has at most `maxEvents` (default 3) lines
 *   4. `memory.md` is missing or <= 32 bytes
 *   5. `scratch/` contains ZERO user artifacts (ignoring `roster.json` and `.sa-meta-*`)
 */
export function pruneOrphanThreadDirs(
  activeThreadIds,
  threadsBaseDir = DEFAULT_THREADS_BASE_DIR,
  { minAgeMs = 10 * 60 * 1000, maxEvents = 3, now = Date.now() } = {}
) {
  const removed = []
  if (!threadsBaseDir || !fs.existsSync(threadsBaseDir)) {
    return { ok: true, removed }
  }
  const activeSet = activeThreadIds instanceof Set ? activeThreadIds : new Set(activeThreadIds || [])
  try {
    const entries = fs.readdirSync(threadsBaseDir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue
      const name = ent.name
      if (activeSet.has(name) || name.startsWith('.')) continue
      const dir = path.join(threadsBaseDir, name)
      try {
        const st = fs.lstatSync(dir)
        if (st.isSymbolicLink() || !st.isDirectory()) continue
        let latestMtime = st.mtimeMs || 0
        const evPath = path.join(dir, 'events.jsonl')
        if (fs.existsSync(evPath)) {
          const evStat = fs.statSync(evPath)
          latestMtime = Math.max(latestMtime, evStat.mtimeMs || 0)
          if (evStat.size > 16384) continue
          const lineCount = fs
            .readFileSync(evPath, 'utf8')
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0).length
          if (lineCount > maxEvents) continue
        }
        const memPath = path.join(dir, 'memory.md')
        if (fs.existsSync(memPath)) {
          const memStat = fs.statSync(memPath)
          latestMtime = Math.max(latestMtime, memStat.mtimeMs || 0)
          if (memStat.size > 32) continue
        }
        const scratchDir = path.join(dir, 'scratch')
        let hasUserScratch = false
        if (fs.existsSync(scratchDir)) {
          const sEntries = fs.readdirSync(scratchDir, { withFileTypes: true })
          for (const se of sEntries) {
            if (/^(?:roster\.json|\.sa-meta-|\.)/i.test(se.name)) continue
            hasUserScratch = true
            break
          }
        }
        if (hasUserScratch) continue
        if (now - latestMtime < minAgeMs) continue
        fs.rmSync(dir, { recursive: true, force: true })
        removed.push(name)
      } catch {
        // fail-open per directory
      }
    }
  } catch {
    return { ok: false, removed }
  }
  return { ok: true, removed }
}
