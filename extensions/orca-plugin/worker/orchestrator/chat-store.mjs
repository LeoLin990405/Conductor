import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { matchProjectForWorktreePath, readProjectBrief } from '../knowledge/index.mjs'
import {
  extractReadableOutput,
  formatModelIdentity,
  getLocalHostId,
  stripAnsi,
  validateFleetHostId
} from '../runtime/index.mjs'
import { extractStructuredTraceEvents } from './freehand-runtime.mjs'

const execFileAsync = promisify(execFile)

// ── Shared Storage Constants & Helpers ────────────────────────────────────────

const DEFAULT_CONDUCTOR_DIR = path.join(os.homedir(), '.conductor')
export const DEFAULT_THREADS_PATH = path.join(DEFAULT_CONDUCTOR_DIR, 'super-threads.json')
export const MAX_PERSISTED_THREADS = 30
export const MAX_PERSISTED_MSGS_PER_THREAD = 120

const DEFAULT_THREADS_BASE_DIR = path.join(DEFAULT_CONDUCTOR_DIR, 'threads')
const SCRATCH_BUDGET_WARN_BYTES = 500 * 1024 * 1024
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

const SCRATCH_INTERNAL_PATTERNS = [
  /^roster\.json$/i,
  /^step-\d+\.log$/i,
  /^\.sa-meta-/i,
  /^\./
]

function writeFileAtomicPrivate(targetPath, content, { dirMode } = {}) {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true })
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, targetPath)
}

function chmodPrivateBestEffort(filePath) {
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // ignore chmod failures on restricted fs
  }
}

function formatEventWorkerIdentity(item = {}) {
  return [
    item.agentLabel || item.agentId,
    [item.modelProvider, item.modelUsed].filter(Boolean).join('/') || item.modelUsed
  ]
    .filter(Boolean)
    .join('/')
}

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

// ── Section 2: Thread Persistence, Workspace Grounding & Step Search ──────────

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

export function normalizeFsPath(p) {
  return String(p || '').trim().replace(/\/+$/, '')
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

export function readStepDetailFromThreads(threads, { threadId = null, msgId = null, pillKey = null, jobId = null } = {}) {
  const list = Array.isArray(threads) ? threads : []
  const th = (threadId ? list.find((t) => t.id === threadId) : null) || list[0] || null
  if (!th) return { ok: false, error: '未找到对应对话线程' }
  let foundMsg = null
  let foundPill = null
  for (let i = (th.messages || []).length - 1; i >= 0; i -= 1) {
    const m = th.messages[i]
    if (msgId && m.id !== msgId) continue
    for (const d of m.delegations || []) {
      if ((jobId && d.jobId === jobId) || (pillKey && d.key === pillKey && (!msgId || m.id === msgId))) {
        foundMsg = m
        foundPill = d
        break
      }
    }
    if (foundPill) break
  }
  if (!foundPill) return { ok: false, error: '未找到该步骤记录' }

  let fullOutput = String(foundPill.output || '')
  let traceEvents = Array.isArray(foundPill.traceEvents) ? foundPill.traceEvents : []
  let isLiveLog = false
  const metaLogPath = foundPill.metaLogPath || null
  const MAX_LOG_READ = 120 * 1024
  if (foundPill.logPath && fs.existsSync(foundPill.logPath)) {
    try {
      const diskTxt = fs.readFileSync(foundPill.logPath, 'utf8')
      if (diskTxt && diskTxt.length > fullOutput.length) {
        fullOutput =
          diskTxt.length > MAX_LOG_READ
            ? `...[前部已截断 ${diskTxt.length - MAX_LOG_READ} 字符，完整日志见 ${foundPill.logPath}]...\n\n${diskTxt.slice(-MAX_LOG_READ)}`
            : diskTxt
      }
    } catch {
      // fallback to in-memory output
    }
  }
  // BUG-02b: When worker is still running (or output is empty) and live metaLogPath exists on disk,
  // read its latest 120KB, strip `[sa-worker:progress] ` prefixes, and recompute richer live traceEvents.
  if ((foundPill.status === 'working' || !fullOutput.trim()) && metaLogPath && fs.existsSync(metaLogPath)) {
    try {
      const st = fs.statSync(metaLogPath)
      let rawMetaTail = ''
      let truncatedBytes = 0
      if (st.size <= MAX_LOG_READ) {
        rawMetaTail = fs.readFileSync(metaLogPath, 'utf8')
      } else {
        truncatedBytes = st.size - MAX_LOG_READ
        const fd = fs.openSync(metaLogPath, 'r')
        try {
          const buf = Buffer.alloc(MAX_LOG_READ)
          const bytesRead = fs.readSync(fd, buf, 0, MAX_LOG_READ, st.size - MAX_LOG_READ)
          rawMetaTail = buf.subarray(0, bytesRead).toString('utf8')
        } finally {
          fs.closeSync(fd)
        }
      }
      const cleanedLines = stripAnsi(rawMetaTail)
        .split(/\r?\n/)
        .map((line) => line.replace(/^\[sa-worker:progress\]\s*/i, ''))
        .filter((line) => {
          const t = line.trim()
          return t.length >= 4 || t.startsWith('[sa-worker]')
        })
      const cleanedLive = cleanedLines.join('\n').trim()
      if (cleanedLive) {
        isLiveLog = true
        fullOutput =
          truncatedBytes > 0
            ? `...[前部已截断 ${truncatedBytes} 字节，实时日志见 ${metaLogPath}]...\n\n${cleanedLive}`
            : cleanedLive
      }
      const liveParsedTraces = extractStructuredTraceEvents(rawMetaTail, { maxEvents: 60 })
      if (liveParsedTraces.length > traceEvents.length) {
        traceEvents = liveParsedTraces
      }
    } catch {
      // fail-open to in-memory output/traceEvents
    }
  }
  let digestContent = ''
  if (foundPill.digestPath && fs.existsSync(foundPill.digestPath)) {
    try {
      digestContent = fs.readFileSync(foundPill.digestPath, 'utf8').slice(0, 12000)
    } catch {
      // ignore
    }
  }
  return {
    ok: true,
    threadId: th.id,
    msgId: foundMsg.id,
    pillKey: foundPill.key,
    jobId: foundPill.jobId || null,
    title: foundPill.title || '',
    agentId: foundPill.agentId || '',
    agentLabel: foundPill.agentLabel || '',
    modelUsed: foundPill.modelUsed || null,
    modelProvider: foundPill.modelProvider || null,
    modelSource: foundPill.modelSource || null,
    status: foundPill.status,
    command: String(foundPill.command || ''),
    output: fullOutput,
    isLiveLog,
    metaLogPath,
    digestContent,
    progressTail: String(foundPill.progressTail || ''),
    traceEvents,
    changedFiles: Array.isArray(foundPill.changedFiles) ? foundPill.changedFiles : [],
    logPath: foundPill.logPath || null,
    digestPath: foundPill.digestPath || null,
    outputFilePath: foundPill.outputFilePath || null,
    failoverNote: foundPill.failoverNote || null,
    error: foundPill.error || null
  }
}

/**
 * Worker-side full-text search across delegation outputs, trace events, commands,
 * and on-disk scratch logs (`logPath` / `outputFilePath`), keeping IPC payloads tiny
 * even when snapshot payloads are slimmed.
 */
export function searchStepLogsInThreads(threads, { query = '', threadId = null, scope = 'thread', limit = 30 } = {}) {
  const list = Array.isArray(threads) ? threads : []
  const qRaw = String(query || '').trim()
  if (!qRaw) return { ok: true, query: '', matches: [], scannedSteps: 0, truncated: false }
  const qLower = qRaw.toLowerCase()
  const maxMatches = Math.max(1, Math.min(80, Number(limit) || 30))
  const MAX_FILE_SCAN_BYTES = 512 * 1024
  const MAX_STEPS_SCANNED = 160
  const targetThreads =
    scope === 'all'
      ? list.slice(0, 20)
      : [(threadId ? list.find((t) => t.id === threadId) : null) || list[0]].filter(Boolean)

  const matches = []
  let scannedSteps = 0
  let truncated = false

  const makeSnippet = (text, idx) => {
    const start = Math.max(0, idx - 60)
    const end = Math.min(text.length, idx + qRaw.length + 120)
    const chunk = text.slice(start, end).replace(/\s+/g, ' ').trim()
    return `${start > 0 ? '…' : ''}${chunk}${end < text.length ? '…' : ''}`
  }

  const scanTextForMatch = (text, source) => {
    if (!text) return null
    const lower = text.toLowerCase()
    const hitIdx = lower.indexOf(qLower)
    if (hitIdx < 0) return null
    const before = text.slice(0, hitIdx)
    const lineNo = before.split('\n').length
    return { source, lineNo, snippet: makeSnippet(text, hitIdx) }
  }

  outer: for (const th of targetThreads) {
    const msgs = Array.isArray(th.messages) ? th.messages : []
    for (let mi = msgs.length - 1; mi >= 0; mi -= 1) {
      const m = msgs[mi]
      if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
      for (let di = m.delegations.length - 1; di >= 0; di -= 1) {
        const d = m.delegations[di]
        if (!d) continue
        scannedSteps += 1
        if (scannedSteps > MAX_STEPS_SCANNED) {
          truncated = true
          break outer
        }

        let hit = null
        // 1. Check metadata/title/error/command
        const metaHit =
          scanTextForMatch(String(d.error || ''), 'error') ||
          scanTextForMatch(String(d.title || ''), 'title') ||
          scanTextForMatch(String(d.command || ''), 'command')
        if (metaHit) hit = metaHit

        // 2. Check structured trace events
        if (!hit && Array.isArray(d.traceEvents)) {
          for (let ti = 0; ti < d.traceEvents.length; ti += 1) {
            const ev = d.traceEvents[ti]
            const evText = `${ev?.label || ''} ${ev?.detail || ''}`.trim()
            const h = scanTextForMatch(evText, 'trace')
            if (h) {
              hit = { ...h, lineNo: ti + 1 }
              break
            }
          }
        }

        // 3. Check in-memory output first, then on-disk logPath / outputFilePath
        if (!hit && d.output) {
          hit = scanTextForMatch(String(d.output), 'output')
        }
        if (!hit && d.logPath && fs.existsSync(d.logPath)) {
          try {
            const st = fs.statSync(d.logPath)
            let diskTxt = ''
            if (st.size <= MAX_FILE_SCAN_BYTES) {
              diskTxt = fs.readFileSync(d.logPath, 'utf8')
            } else {
              const fd = fs.openSync(d.logPath, 'r')
              try {
                const buf = Buffer.alloc(MAX_FILE_SCAN_BYTES)
                const bytesRead = fs.readSync(fd, buf, 0, MAX_FILE_SCAN_BYTES, st.size - MAX_FILE_SCAN_BYTES)
                diskTxt = buf.subarray(0, bytesRead).toString('utf8')
              } finally {
                fs.closeSync(fd)
              }
            }
            hit = scanTextForMatch(diskTxt, 'log')
          } catch {
            // ignore unreadable scratch file
          }
        }
        if (!hit && d.outputFilePath && fs.existsSync(d.outputFilePath)) {
          try {
            const st = fs.statSync(d.outputFilePath)
            if (st.size <= MAX_FILE_SCAN_BYTES) {
              hit = scanTextForMatch(fs.readFileSync(d.outputFilePath, 'utf8'), 'artifact')
            }
          } catch {
            // ignore
          }
        }

        if (hit) {
          matches.push({
            threadId: th.id,
            threadTitle: th.title || '新协作对话',
            msgId: m.id,
            pillKey: d.key,
            jobId: d.jobId || null,
            title: d.title || '后台任务',
            agentId: d.agentId || '',
            agentLabel: d.agentLabel || d.agentId || '',
            vendor: d.vendor || '',
            modelUsed: d.modelUsed || null,
            modelProvider: d.modelProvider || null,
            modelSource: d.modelSource || null,
            status: d.status || 'done',
            source: hit.source,
            lineNo: hit.lineNo,
            snippet: hit.snippet,
            startedAt: d.startedAt || m.createdAt || 0
          })
          if (matches.length >= maxMatches) {
            truncated = true
            break outer
          }
        }
      }
    }
  }

  return {
    ok: true,
    query: qRaw,
    scope,
    matches,
    scannedSteps,
    truncated
  }
}

// ── Section 3: Append-Only Event Store, Scratch Artifacts & Memory Ledger ─────

function sanitizeThreadId(threadId) {
  return String(threadId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default'
}

function sameWorktreePath(a, b) {
  const na = normalizeFsPath(a)
  const nb = normalizeFsPath(b)
  if (!na || !nb) return false
  return na === nb
}

function summarizeText(raw, maxLen = 220) {
  const clean = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[sa-worker]') && !l.startsWith('[sa-worker:'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

export function getThreadEventsPath(threadId, baseDir = DEFAULT_THREADS_BASE_DIR) {
  const safeId = sanitizeThreadId(threadId)
  return path.join(baseDir, safeId, 'events.jsonl')
}

function readAllEventsRaw(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) return []
  try {
    const raw = fs.readFileSync(eventsPath, 'utf8')
    const out = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && parsed.type) {
          out.push(parsed)
        }
      } catch {
        // skip truncated/corrupt tail line safely
      }
    }
    return out
  } catch {
    return []
  }
}

// Per-file sequence cache so appendThreadEvent stays O(1) instead of re-reading the entire JSONL on every event.
const lastSeqCache = new Map()
// Per-file lifecycle dedup cache (v12.0 DET-06 fix: never emit duplicate `turn.started` per turnId
// or duplicate `worker.runtime` per (turnId, pillKey, agentId, modelUsed)).
const lifecycleDedupCache = new Map()
// Per-file (mtimeMs, size) read cache so getSnapshot's frequent readThreadEvents calls avoid re-parsing events.jsonl.
const eventsReadCache = new Map()

function makeWorkerRuntimeDedupKey(turnId, payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {}
  return `${String(turnId || '')}|${String(p.pillKey || '')}|${String(p.agentId || '')}|${String(p.modelUsed || '')}`
}

function getOrLoadLifecycleDedupState(eventsPath) {
  let stat = null
  try {
    if (eventsPath && fs.existsSync(eventsPath)) stat = fs.statSync(eventsPath)
  } catch {
    stat = null
  }
  const hit = lifecycleDedupCache.get(eventsPath)
  if (hit && (!stat ? hit.size === 0 : hit.size === stat.size && hit.mtimeMs === stat.mtimeMs)) {
    return hit
  }
  const turnStartedIds = new Set()
  const workerRuntimeKeys = new Set()
  if (stat && stat.size > 0) {
    for (const ev of readAllEventsRaw(eventsPath)) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'turn.started' && ev.turnId) {
        turnStartedIds.add(String(ev.turnId))
      } else if (ev.type === 'worker.runtime') {
        workerRuntimeKeys.add(makeWorkerRuntimeDedupKey(ev.turnId, ev.payload))
      }
    }
  }
  const state = {
    size: stat ? stat.size : 0,
    mtimeMs: stat ? stat.mtimeMs : 0,
    turnStartedIds,
    workerRuntimeKeys
  }
  lifecycleDedupCache.set(eventsPath, state)
  if (lifecycleDedupCache.size > 256) {
    const oldest = lifecycleDedupCache.keys().next().value
    lifecycleDedupCache.delete(oldest)
  }
  return state
}

function readAllEventsCached(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) {
    eventsReadCache.delete(eventsPath)
    return { events: [], unfilteredStats: { total: 0, totalAll: 0, turns: 0, completedSteps: 0, failedSteps: 0, cancelledSteps: 0 } }
  }
  let stat = null
  try {
    stat = fs.statSync(eventsPath)
  } catch {
    return { events: [], unfilteredStats: { total: 0, totalAll: 0, turns: 0, completedSteps: 0, failedSteps: 0, cancelledSteps: 0 } }
  }
  const hit = eventsReadCache.get(eventsPath)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit
  }
  const events = readAllEventsRaw(eventsPath)
  const unfilteredStats = {
    total: events.length,
    totalAll: events.length,
    turns: events.filter((e) => e.type === 'turn.started').length,
    completedSteps: events.filter((e) => e.type === 'step.completed').length,
    failedSteps: events.filter((e) => e.type === 'step.failed').length,
    cancelledSteps: events.filter((e) => e.type === 'step.cancelled').length
  }
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, events, unfilteredStats }
  eventsReadCache.set(eventsPath, entry)
  if (eventsReadCache.size > 64) {
    const oldest = eventsReadCache.keys().next().value
    eventsReadCache.delete(oldest)
  }
  return entry
}

function readTailLastSeq(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) return 0
  try {
    const stat = fs.statSync(eventsPath)
    if (!stat.size) return 0
    const tailBytes = Math.min(stat.size, 8192)
    const fd = fs.openSync(eventsPath, 'r')
    try {
      const buf = Buffer.alloc(tailBytes)
      const bytesRead = fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes)
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/).filter((l) => l.trim())
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i])
          if (parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.seq))) {
            return Number(parsed.seq)
          }
        } catch {
          // continue scanning backward
        }
      }
    } finally {
      fs.closeSync(fd)
    }
    const all = readAllEventsRaw(eventsPath)
    return all.length > 0 ? Number(all[all.length - 1].seq || all.length) : 0
  } catch {
    return 0
  }
}

export function appendThreadEvent(threadId, event = {}, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!threadId || !event?.type) return null
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  try {
    fs.mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 })
    const evType = String(event.type)
    const evTurnId = event.turnId ? String(event.turnId) : null
    const evPayload = event.payload && typeof event.payload === 'object' ? event.payload : {}
    const dedup = getOrLoadLifecycleDedupState(eventsPath)
    if (evType === 'turn.started' && evTurnId && dedup.turnStartedIds.has(evTurnId)) {
      return null
    }
    if (evType === 'worker.runtime') {
      const rtKey = makeWorkerRuntimeDedupKey(evTurnId, evPayload)
      if (dedup.workerRuntimeKeys.has(rtKey)) return null
    }
    let lastSeq = lastSeqCache.get(eventsPath)
    if (lastSeq === undefined) {
      lastSeq = readTailLastSeq(eventsPath)
    }
    const nextSeq = lastSeq + 1
    const record = {
      seq: nextSeq,
      ts: Number(event.ts || Date.now()),
      threadId: String(threadId),
      turnId: evTurnId,
      worktreePath: normalizeFsPath(event.worktreePath) || null,
      worktreeName: event.worktreeName ? String(event.worktreeName).slice(0, 120) : '',
      type: evType,
      payload: evPayload
    }
    fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    lastSeqCache.set(eventsPath, nextSeq)
    if (lastSeqCache.size > 256) {
      const oldest = lastSeqCache.keys().next().value
      lastSeqCache.delete(oldest)
    }
    if (evType === 'turn.started' && evTurnId) dedup.turnStartedIds.add(evTurnId)
    if (evType === 'worker.runtime') dedup.workerRuntimeKeys.add(makeWorkerRuntimeDedupKey(evTurnId, evPayload))
    try {
      const st = fs.statSync(eventsPath)
      dedup.size = st.size
      dedup.mtimeMs = st.mtimeMs
    } catch {
      // ignore stat refresh error
    }
    chmodPrivateBestEffort(eventsPath)
    return record
  } catch {
    return null
  }
}

export function backfillThreadEventsIfNeeded(thread, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!thread?.id || !Array.isArray(thread.messages) || thread.messages.length === 0) return false
  const eventsPath = getThreadEventsPath(thread.id, baseDir)
  const existingEvents = fs.existsSync(eventsPath) ? readAllEventsRaw(eventsPath) : []
  if (existingEvents.length > 0) return false

  const existingTurnIds = new Set(
    existingEvents
      .filter((e) => e && e.type === 'turn.started' && e.turnId)
      .map((e) => String(e.turnId))
  )
  const records = []
  let seq = 0
  const push = (ev) => {
    seq += 1
    records.push({
      seq,
      ts: Number(ev.ts || Date.now()),
      threadId: String(thread.id),
      turnId: ev.turnId ? String(ev.turnId) : null,
      worktreePath: normalizeFsPath(ev.worktreePath) || null,
      worktreeName: ev.worktreeName ? String(ev.worktreeName).slice(0, 120) : '',
      type: String(ev.type),
      payload: ev.payload || {}
    })
  }

  let pendingUser = null
  for (const m of thread.messages) {
    if (!m) continue
    if (m.role === 'user') {
      pendingUser = m
      continue
    }
    if (m.role !== 'assistant') continue
    // Skip a brand-new in-flight turn whose live `turn.started` event is about to be recorded;
    // otherwise getSnapshot() during sendMessage() writes a duplicate `mode: 'backfill'` event.
    if (m.status === 'thinking' && !m.finishedAt && (!Array.isArray(m.delegations) || m.delegations.length === 0)) {
      pendingUser = null
      continue
    }
    const wtPath = normalizeFsPath(m.worktreePath) || null
    const wtName = String(m.worktreeName || '')
    const turnId = m.id || `turn_${seq + 1}`
    if (existingTurnIds.has(String(turnId))) {
      pendingUser = null
      continue
    }
    existingTurnIds.add(String(turnId))
    push({
      ts: pendingUser?.createdAt || m.createdAt || Date.now(),
      turnId,
      worktreePath: wtPath,
      worktreeName: wtName,
      type: 'turn.started',
      payload: {
        userText: String(pendingUser?.content || '').slice(0, 400),
        brainId: m.brainId || thread.brainId || '',
        targetHost: m.targetHost || thread.targetHost || '',
        mode: 'backfill'
      }
    })
    pendingUser = null

    for (const d of m.delegations || []) {
      if (!d) continue
      const st = String(d.status || '')
      const type =
        st === 'done'
          ? 'step.completed'
          : st === 'cancelled'
            ? 'step.cancelled'
            : st === 'failed'
              ? 'step.failed'
              : 'step.dispatched'
      push({
        ts: d.finishedAt || d.startedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type,
        payload: {
          pillKey: d.key || '',
          title: String(d.title || '').slice(0, 140),
          role: d.role || 'worker',
          agentId: d.agentId || '',
          agentLabel: d.agentLabel || d.agentId || '',
          vendor: d.vendor || '',
          modelUsed: d.modelUsed || null,
          modelProvider: d.modelProvider || null,
          modelSource: d.modelSource || null,
          execMode: d.execMode || null,
          effort: d.effort || null,
          elapsedMs: Number(d.elapsedMs || 0),
          exitCode: d.exitCode ?? null,
          error: d.error ? String(d.error).slice(0, 260) : null,
          logPath: d.logPath || null,
          changedFiles: Array.isArray(d.changedFiles) ? d.changedFiles.slice(0, 20) : [],
          reviewVerdict: d.reviewVerdict || null,
          summary: summarizeText(d.output || d.progressTail || '', 260)
        }
      })
    }

    if (m.attention?.question) {
      push({
        ts: m.attention.createdAt || m.finishedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type: 'attention.asked',
        payload: {
          question: String(m.attention.question || '').slice(0, 260),
          context: String(m.attention.context || '').slice(0, 260)
        }
      })
      if (m.attention.answeredAt) {
        push({
          ts: m.attention.answeredAt,
          turnId,
          worktreePath: wtPath,
          worktreeName: wtName,
          type: 'attention.answered',
          payload: {
            answer: String(m.attention.answer || '').slice(0, 260)
          }
        })
      }
    }

    if (m.status === 'done') {
      push({
        ts: m.finishedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type: 'turn.completed',
        payload: {
          status: 'done',
          stepCount: Number(m.meter?.step || (m.delegations || []).length || 0),
          workerCalls: Number(m.meter?.workerCalls || 0),
          contentPreview: summarizeText(m.content || '', 300),
          diffStat: String(m.diffStat || '').slice(0, 300)
        }
      })
    } else if (m.status === 'cancelled' || m.status === 'error') {
      push({
        ts: m.finishedAt || m.createdAt || Date.now(),
        turnId,
        worktreePath: wtPath,
        worktreeName: wtName,
        type: 'turn.interrupted',
        payload: {
          status: m.status,
          error: m.error ? String(m.error).slice(0, 240) : null,
          completedSteps: (m.delegations || []).filter((d) => d?.status === 'done').length,
          failedSteps: (m.delegations || []).filter((d) => d?.status === 'failed' || d?.status === 'cancelled').length
        }
      })
    }
  }

  if (records.length === 0) return false
  try {
    writeFileAtomicPrivate(eventsPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, { dirMode: 0o700 })
    lastSeqCache.set(eventsPath, seq)
    lifecycleDedupCache.delete(eventsPath)
    return true
  } catch {
    return false
  }
}

export function listScratchArtifacts(scratchDir, { maxFiles = 20 } = {}) {
  if (!scratchDir || !fs.existsSync(scratchDir)) return []
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
    const out = []
    for (const ent of entries) {
      if (!ent.isFile()) continue
      if (SCRATCH_INTERNAL_PATTERNS.some((re) => re.test(ent.name))) continue
      const full = path.join(scratchDir, ent.name)
      try {
        const st = fs.statSync(full)
        out.push({
          name: ent.name,
          path: full,
          bytes: st.size,
          mtimeMs: st.mtimeMs
        })
      } catch {
        // ignore vanished file
      }
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return out.slice(0, maxFiles)
  } catch {
    return []
  }
}

function resolveSafeScratchTarget(scratchDir, name) {
  const cleanName = String(name || '').trim()
  if (!scratchDir || !cleanName) return { ok: false, error: '无效的文件或目录名' }
  if (
    cleanName === '.' ||
    cleanName === '..' ||
    cleanName.includes('/') ||
    cleanName.includes('\\') ||
    cleanName.includes('\0') ||
    /^\.sa-meta-/i.test(cleanName)
  ) {
    return { ok: false, error: '非法路径名称（仅允许访问当前工单 scratch 一级条目）' }
  }
  try {
    if (!fs.existsSync(scratchDir)) return { ok: false, error: '当前工单尚无 scratch 产物目录' }
    const baseReal = fs.realpathSync(scratchDir)
    const targetPath = path.resolve(baseReal, cleanName)
    if (!targetPath.startsWith(`${baseReal}${path.sep}`)) {
      return { ok: false, error: '路径越界，已拒绝访问' }
    }
    if (!fs.existsSync(targetPath)) return { ok: false, error: '目标文件或目录不存在' }
    const lst = fs.lstatSync(targetPath)
    if (lst.isSymbolicLink()) {
      const linkReal = fs.realpathSync(targetPath)
      if (!linkReal.startsWith(`${baseReal}${path.sep}`)) {
        return { ok: false, error: '符号链接指向 scratch 目录之外，已拒绝' }
      }
    }
    return { ok: true, baseReal, targetPath, name: cleanName, stat: lst }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

async function measureDirectoryBytes(dirPath) {
  try {
    const { stdout } = await execFileAsync('du', ['-sk', dirPath], { timeout: 2500, maxBuffer: 64 * 1024 })
    const kb = Number(String(stdout || '').trim().split(/\s+/)[0])
    if (Number.isFinite(kb) && kb >= 0) return kb * 1024
  } catch {
    // fallback to bounded JS walk
  }
  let total = 0
  let visited = 0
  const stack = [dirPath]
  while (stack.length > 0 && visited < 4000) {
    const cur = stack.pop()
    try {
      const ents = fs.readdirSync(cur, { withFileTypes: true })
      for (const e of ents) {
        visited += 1
        if (visited >= 4000) break
        const p = path.join(cur, e.name)
        try {
          if (e.isDirectory()) stack.push(p)
          else if (e.isFile()) total += fs.statSync(p).size
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return total
}

function classifyScratchItem(name, isDir) {
  if (isDir) return 'dir'
  if (/\.log$/i.test(name)) return 'log'
  if (/\.(?:md|markdown|txt|patch|diff|json|ya?ml|csv|sql|py|ts|tsx|js|mjs|sh)$/i.test(name)) return 'doc'
  return 'file'
}

export async function inspectScratchDirectory(scratchDir, { maxItems = 80 } = {}) {
  if (!scratchDir || !fs.existsSync(scratchDir)) {
    return { ok: true, dir: scratchDir || '', totalBytes: 0, overBudget: false, items: [] }
  }
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
    const rawItems = []
    for (const ent of entries) {
      if (/^(?:roster\.json|\.sa-meta-|\.)/i.test(ent.name)) continue
      const full = path.join(scratchDir, ent.name)
      try {
        const st = fs.lstatSync(full)
        if (st.isSymbolicLink()) continue
        const isDir = st.isDirectory()
        if (!isDir && !st.isFile()) continue
        rawItems.push({ name: ent.name, full, isDir, mtimeMs: st.mtimeMs, fileBytes: isDir ? 0 : st.size })
      } catch {
        // ignore vanished entries
      }
    }

    const items = await Promise.all(
      rawItems.map(async (it) => {
        const bytes = it.isDir ? await measureDirectoryBytes(it.full) : it.fileBytes
        return {
          name: it.name,
          kind: classifyScratchItem(it.name, it.isDir),
          isDir: it.isDir,
          bytes,
          mtimeMs: it.mtimeMs
        }
      })
    )

    items.sort((a, b) => {
      // Surface oversized directories (>10 MB) or newest docs clearly
      if (a.isDir !== b.isDir && (a.bytes >= 10 * 1024 * 1024 || b.bytes >= 10 * 1024 * 1024)) {
        return b.bytes - a.bytes
      }
      return b.mtimeMs - a.mtimeMs
    })

    const totalBytes = items.reduce((acc, x) => acc + Number(x.bytes || 0), 0)
    return {
      ok: true,
      dir: scratchDir,
      totalBytes,
      overBudget: totalBytes >= SCRATCH_BUDGET_WARN_BYTES,
      budgetWarnBytes: SCRATCH_BUDGET_WARN_BYTES,
      items: items.slice(0, maxItems)
    }
  } catch (err) {
    return { ok: false, dir: scratchDir, totalBytes: 0, overBudget: false, items: [], error: String(err?.message || err) }
  }
}

export function readScratchArtifact(scratchDir, name, { maxBytes = 120 * 1024 } = {}) {
  const resolved = resolveSafeScratchTarget(scratchDir, name)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  if (resolved.stat.isDirectory()) {
    return { ok: false, error: '该条目是目录，无法按文本预览（可在列表查看空间占用或按需清理）' }
  }
  try {
    const totalBytes = resolved.stat.size
    const readLen = Math.min(totalBytes, Math.max(4096, Number(maxBytes) || 120 * 1024))
    const fd = fs.openSync(resolved.targetPath, 'r')
    let buf
    try {
      const rawBuf = Buffer.alloc(readLen)
      const bytesRead = fs.readSync(fd, rawBuf, 0, readLen, 0)
      buf = rawBuf.subarray(0, bytesRead)
    } finally {
      fs.closeSync(fd)
    }
    const probeLen = Math.min(buf.length, 4096)
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) {
        return { ok: false, error: '该文件为二进制产物，不支持文本预览' }
      }
    }
    return {
      ok: true,
      name: resolved.name,
      path: resolved.targetPath,
      bytes: totalBytes,
      truncated: totalBytes > readLen,
      isMarkdown: /\.(?:md|markdown)$/i.test(resolved.name),
      content: buf.toString('utf8')
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

export async function deleteScratchArtifact(scratchDir, name) {
  const resolved = resolveSafeScratchTarget(scratchDir, name)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  try {
    fs.rmSync(resolved.targetPath, { recursive: true, force: true })
    const next = await inspectScratchDirectory(scratchDir)
    return { ok: true, deleted: resolved.name, ...next }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

export function readThreadEvents(
  threadId,
  { baseDir = DEFAULT_THREADS_BASE_DIR, limit = 200, worktreePath = null, types = null } = {}
) {
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  const cached = readAllEventsCached(eventsPath)
  let all = cached.events
  const totalAll = all.length
  const hasFilters = Boolean(worktreePath) || (Array.isArray(types) && types.length > 0)
  if (worktreePath) {
    all = all.filter((e) => !e.worktreePath || sameWorktreePath(e.worktreePath, worktreePath))
  }
  if (Array.isArray(types) && types.length > 0) {
    const typeSet = new Set(types)
    all = all.filter((e) => typeSet.has(e.type))
  }
  const stats = hasFilters
    ? {
        total: all.length,
        totalAll,
        turns: all.filter((e) => e.type === 'turn.started').length,
        completedSteps: all.filter((e) => e.type === 'step.completed').length,
        failedSteps: all.filter((e) => e.type === 'step.failed').length,
        cancelledSteps: all.filter((e) => e.type === 'step.cancelled').length
      }
    : { ...cached.unfilteredStats }
  const sliced = limit > 0 && all.length > limit ? all.slice(-limit) : all
  return { path: eventsPath, total: all.length, events: sliced, stats }
}

/**
 * Build a concise, repo-scoped checkpoint block from the append-only event store
 * and scratch directory so both Breakpoint Resume and follow-up turns ("请继续")
 * inherit finished worker results without repeating expensive work or mixing repos.
 */
export function buildEventCheckpointContext({
  threadId,
  worktreePath = null,
  scratchDir = null,
  baseDir = DEFAULT_THREADS_BASE_DIR,
  resumeTurnId = null,
  maxCompleted = 10,
  maxFailed = 4,
  maxChars = 2800
} = {}) {
  const eventsPath = getThreadEventsPath(threadId, baseDir)
  const rawEvents = readAllEventsRaw(eventsPath)
  const targetWt = normalizeFsPath(worktreePath)

  // Strictly scope to current repository when known, preventing drifted-repo contamination
  const scopedEvents = targetWt
    ? rawEvents.filter((e) => sameWorktreePath(e.worktreePath, targetWt))
    : rawEvents
  const ignoredOtherRepoSteps = targetWt
    ? rawEvents.filter(
        (e) =>
          (e.type === 'step.completed' || e.type === 'step.failed' || e.type === 'step.cancelled') &&
          e.worktreePath &&
          !sameWorktreePath(e.worktreePath, targetWt)
      ).length
    : 0

  const completed = scopedEvents.filter((e) => e.type === 'step.completed').slice(-maxCompleted)
  const interrupted = scopedEvents
    .filter((e) => {
      if (e.type !== 'step.failed' && e.type !== 'step.cancelled') return false
      if (resumeTurnId) return e.turnId === resumeTurnId
      return true
    })
    .slice(-maxFailed)
  const artifacts = listScratchArtifacts(scratchDir, { maxFiles: 12 })

  if (completed.length === 0 && interrupted.length === 0 && artifacts.length === 0) {
    return {
      block: '',
      completedCount: 0,
      interruptedCount: 0,
      artifactCount: 0,
      ignoredOtherRepoSteps
    }
  }

  const lines = []
  lines.push(
    resumeTurnId
      ? `[Resume Checkpoint from Durable Event Store — repo: ${targetWt || 'workspace'}]`
      : `[Durable Event Ledger & Scratch Artifacts — repo: ${targetWt || 'workspace'}]`
  )
  if (resumeTurnId) {
    lines.push(
      'RESUME RULE: You are resuming an interrupted turn from a durable breakpoint. NEVER re-dispatch already-completed steps listed below; reuse their summaries, changed files, and scratch artifacts directly, and continue from the interrupted/remaining work.'
    )
  } else {
    lines.push(
      'CONTINUITY RULE: Completed steps & scratch files below already ran on this repository in this thread. Reuse them directly instead of repeating completed research or setup.'
    )
  }

  if (completed.length > 0) {
    lines.push(`Completed steps (${completed.length}):`)
    for (const ev of completed) {
      const p = ev.payload || {}
      const sec = p.elapsedMs ? `${Math.round(p.elapsedMs / 1000)}s` : ''
      const who = formatEventWorkerIdentity(p)
      const files =
        Array.isArray(p.changedFiles) && p.changedFiles.length > 0
          ? ` | files: ${p.changedFiles.slice(0, 5).map((f) => f.path || f).join(', ')}`
          : ''
      const logHint = p.logPath ? ` | log: ${p.logPath}` : ''
      const digest = p.summary ? ` — ${p.summary}` : ''
      lines.push(`- [DONE #${ev.seq}] ${p.title || p.pillKey || 'step'} (${[who, sec].filter(Boolean).join(', ')})${files}${logHint}${digest}`)
    }
  }

  if (interrupted.length > 0) {
    lines.push(`Interrupted / failed steps (${interrupted.length}):`)
    for (const ev of interrupted) {
      const p = ev.payload || {}
      const tag = ev.type === 'step.cancelled' ? 'CANCELLED' : 'FAILED'
      const err = p.error ? ` — ${p.error}` : ''
      lines.push(`- [${tag} #${ev.seq}] ${p.title || p.pillKey || 'step'} (${p.agentLabel || p.agentId || 'worker'})${err}`)
    }
  }

  if (artifacts.length > 0) {
    lines.push(`Existing $SA_SCRATCH_DIR artifacts (${artifacts.length}):`)
    for (const a of artifacts) {
      const kb = a.bytes >= 1024 ? `${(a.bytes / 1024).toFixed(1)}KB` : `${a.bytes}B`
      lines.push(`- ${a.name} (${kb}) -> ${a.path}`)
    }
  }

  if (ignoredOtherRepoSteps > 0) {
    lines.push(`(Note: ${ignoredOtherRepoSteps} step(s) from another repository were isolated and excluded.)`)
  }

  return {
    block: lines.join('\n').slice(0, maxChars),
    completedCount: completed.length,
    interruptedCount: interrupted.length,
    artifactCount: artifacts.length,
    ignoredOtherRepoSteps
  }
}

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
 * Append a sanitized per-call Supervisor Brain telemetry record to
 * `~/.conductor/threads/<threadId>/brain-trace.jsonl` (0600) so wasted steps,
 * format retries, and dispatcher blocks are diagnosable post-run.
 */
export function appendBrainTrace(threadId, entry = {}, baseDir = DEFAULT_THREADS_BASE_DIR) {
  if (!threadId || !entry || typeof entry !== 'object') return null
  const safeId = sanitizeThreadId(threadId)
  const tracePath = path.join(baseDir, safeId, 'brain-trace.jsonl')
  try {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true, mode: 0o700 })
    const rec = {
      ts: Number(entry.ts || Date.now()),
      threadId: String(threadId),
      turnId: entry.turnId ? String(entry.turnId) : null,
      step: Number(entry.step || 0),
      brainId: String(entry.brainId || ''),
      latencyMs: Math.max(0, Math.round(Number(entry.latencyMs || 0))),
      promptChars: Math.max(0, Math.round(Number(entry.promptChars || 0))),
      outputChars: Math.max(0, Math.round(Number(entry.outputChars || 0))),
      parsedActions: Array.isArray(entry.parsedActions) ? entry.parsedActions.slice(0, 8) : [],
      outcome: String(entry.outcome || 'ok'),
      note: entry.note ? String(entry.note).slice(0, 200) : ''
    }
    fs.appendFileSync(tracePath, `${JSON.stringify(rec)}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodPrivateBestEffort(tracePath)
    return rec
  } catch {
    return null
  }
}

/**
 * Auto-distill large worker outputs (> 1500 chars) into a clean, compact markdown digest
 * inside `$SA_SCRATCH_DIR/digest-<turnTag>-<pillKey>.md` so downstream workers don't waste
 * time reading 50KB+ raw terminal logs or colliding across turns.
 */
export function writeStepDigest({
  scratchDir,
  turnId = '',
  pillKey = 'step',
  title = '',
  agentLabel = '',
  modelUsed = '',
  output = '',
  changedFiles = [],
  minOutputChars = 1500,
  maxDigestChars = 2400
} = {}) {
  const raw = String(output || '')
  if (!scratchDir || raw.length < minOutputChars) return null
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
    const safeKey = String(pillKey || 'step').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
    const shortTurn = String(turnId || '')
      .replace(/^m_[au]_/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(-10)
    const fileName = shortTurn ? `digest-${shortTurn}-${safeKey}.md` : `digest-${safeKey}.md`
    const digestPath = path.join(scratchDir, fileName)
    const cleanedLines = raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => {
        const t = l.trim()
        if (!t) return false
        if (t.startsWith('[sa-worker]') || t.startsWith('[sa-worker:')) return false
        // Never allow raw stream-json protocol frames (init / user prompt echo) to pollute step digests
        if (t.startsWith('{"type":')) return false
        if (/^执行命令:|^thinking\b|^Reading\b/i.test(t)) return false
        return true
      })

    const head = cleanedLines.slice(0, 18)
    const tail = cleanedLines.length > 36 ? cleanedLines.slice(-18) : cleanedLines.slice(18)
    const body =
      cleanedLines.length > 36
        ? [...head, '', `... (omitted ${cleanedLines.length - 36} middle lines; full output in step log) ...`, '', ...tail].join('\n')
        : cleanedLines.join('\n')

    const header = [
      `# Step Digest: ${title || safeKey}`,
      `- Worker: ${[agentLabel, modelUsed].filter(Boolean).join(' / ') || 'worker'}`,
      Array.isArray(changedFiles) && changedFiles.length > 0
        ? `- Changed files: ${changedFiles.slice(0, 12).map((f) => f.path || f).join(', ')}`
        : null,
      ''
    ]
      .filter((x) => x !== null)
      .join('\n')

    const content = `${header}${body.slice(0, maxDigestChars)}\n`
    fs.writeFileSync(digestPath, content, { encoding: 'utf8', mode: 0o600 })
    chmodPrivateBestEffort(digestPath)
    return digestPath
  } catch {
    return null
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
