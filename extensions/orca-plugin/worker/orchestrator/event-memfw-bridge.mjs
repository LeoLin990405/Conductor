/**
 * worker/orchestrator/event-memfw-bridge.mjs — 3FS Event Store -> memfw Conversations & Dream Bridge Exporter
 *
 * Pure Node.js 20+ ESM, zero runtime npm deps, zero intra-domain cycles (`orchestrator -> knowledge`).
 * Truth source: `<threadDir>/events.jsonl` (legacy) or `events/manifest.json` + `seg-*.jsonl[.gz]` (segmented).
 * Cursor sidecar: `<threadDir>/events/memfw-export.json` (0o600, atomic write, symlink-rejected).
 * Legacy reads stream in bounded 256 KiB chunks through last `\n` and verify `headHash` (NEVER drops >1 MiB).
 * Fail-closed security: `redactSecretTokens` + `taintCheckMemoryProposal` + residual check -> `withheld: true`
 * with blanked text fields. Cross-thread clustering requires >= `minIndependentThreads` (default 2) distinct
 * `threadId`s per `(worktreePath, eventType, conceptKey)` and ALWAYS sets `authority: false`, `status: 'unconfirmed'`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import {
  EVENT_DISTILL_ORIGIN,
  RECURRING_FRICTION_EVENT_TYPES,
  redactSecretTokens,
  taintCheckMemoryProposal
} from '../knowledge/index.mjs'
import { hasSegmentedEvents, loadManifest, querySegmentedEvents } from './event-segment-store.mjs'
import { loadThreadSidecarIndex, writeFileAtomicPrivateAsync } from './event-sidecar-index.mjs'

export const BRIDGE_CURSOR_VERSION = 1
export const BRIDGE_CURSOR_FILENAME = 'memfw-export.json'

const EVENTS_SUBDIR = 'events'
const MANIFEST_FILENAME = 'manifest.json'
const HEAD_HASH_BYTES = 512
const DEFAULT_CHUNK_BYTES = 262_144
const DEFAULT_MAX_LINE_BYTES = 1_048_576
const DEFAULT_MIN_INDEPENDENT_THREADS = 2
const MAX_CHANGED_FILES = 15
const MAX_EVIDENCE_REFS = 20
const OPEN_NOFOLLOW = fs.constants.O_NOFOLLOW || 0
const SHA256_RE = /^[0-9a-f]{64}$/

export const NOISE_EVENT_TYPES = Object.freeze([
  'heartbeat', 'progress', 'progress.tick', 'step.progress', 'step.tick', 'step.heartbeat',
  'worker.heartbeat', 'worker.progress', 'job.heartbeat', 'job.progress', 'job.alive_extended',
  'batch.barrier_waiting', 'stream.delta', 'stream.chunk', 'output.empty', 'job.empty_exit',
  'step.deduped_active_orca_session', 'step.deduped_already_completed', 'step.serialized',
  'worker.runtime', 'dispatcher.op',
  'judge.context_readiness', 'judge.domain_kind', 'judge.goal_intent', 'judge.grill_need',
  'judge.grounding', 'judge.guard', 'judge.memory_gate', 'judge.readonly_constraint',
  'judge.supervision', 'judge.write_intent'
])

export const HIGH_SIGNAL_EVENT_TYPES = Object.freeze([
  'step.failed', 'review.rejected', 'plan.review_rejected',
  'attention.ask_suppressed', 'craq.lease_conflict', 'sqcq.circuit_breaker',
  ...RECURRING_FRICTION_EVENT_TYPES
])

const NOISE_TYPE_SET = new Set(NOISE_EVENT_TYPES)
const HIGH_SIGNAL_TYPE_SET = new Set(HIGH_SIGNAL_EVENT_TYPES)
const NOISE_TYPE_PATTERN = /(?:^|\.)(?:heartbeat|tick|progress|ping|noop|delta)$/i
const EMPTY_OUTPUT_TYPES = new Set(['step.output', 'worker.output', 'job.output', 'turn.output'])
const TURN_END_TYPES = new Set(['turn.completed', 'turn.finished', 'turn.failed', 'turn.cancelled', 'turn.interrupted'])
const STEP_TRACK_TYPES = new Set(['step.dispatched', 'step.started', 'step.completed', 'step.failed', 'step.cancelled'])

const RESIDUAL_SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)_(?:live|test|proj|admin)_[A-Za-z0-9_-]{8,}\b/i,
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,})\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:AIza[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{12,})\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?\b/,
  /\b(?:Bearer|Basic)\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/i
]

const CONCEPT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'when',
  'step', 'task', 'run', 'worker', 'agent', 'retry', 'fix', 'check', 'update',
  'failed', 'error', 'true', 'false', 'null', 'undefined', 'redacted', 'key', 'token'
])

const GENERIC_TITLES = new Set([
  'worker', 'worker step', 'shell step', 'run step', 'run task',
  'step', 'task', 'retry', 'default', 'background job', '后台任务', '任务步骤'
])

const makeError = (code, message, cause) => Object.assign(new Error(message), { code, ...(cause !== undefined ? { cause } : {}) })
const clampInt = (raw, min, max, fallback) => { const n = Number(raw); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback }
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function rejectSymlinkSync(targetPath) {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) throw makeError('ERR_SYMLINK', `Refusing to access symbolic link: ${targetPath}`)
  } catch (err) {
    if (err?.code === 'ENOENT') return
    throw err
  }
}

async function rejectSymlinkAsync(targetPath) {
  try {
    if ((await fsp.lstat(targetPath)).isSymbolicLink()) throw makeError('ERR_SYMLINK', `Refusing to access symbolic link: ${targetPath}`)
  } catch (err) {
    if (err?.code === 'ENOENT') return
    throw err
  }
}

function normalizeWorktreePath(raw) {
  const clean = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return clean ? redactSecretTokens(clean).slice(0, 1024) : ''
}

function collapseText(raw, maxLen = 280) {
  const str = String(raw ?? '').trim()
  if (!str) return ''
  const compact = redactSecretTokens(str.length > 8192 ? str.slice(0, 8192) : str).replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  return compact.length > maxLen ? `${compact.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : compact
}

const hasResidualSecret = (text) => Boolean(text && (text.includes('[REDACTED_OVERSIZED]') || RESIDUAL_SECRET_PATTERNS.some((re) => re.test(text))))

function collectTaintReasons(taint, reasons) {
  if (!taint?.tainted) return false
  for (const f of taint.findings || []) {
    if (f?.code && !reasons.includes(f.code)) reasons.push(f.code)
  }
  if (reasons.length === 0) reasons.push('TAINT_DETECTED')
  return true
}

function gateTextBundle(fields, { source = EVENT_DISTILL_ORIGIN, provenance = '' } = {}) {
  const cleaned = {}
  const reasons = []
  const rawVals = Object.fromEntries(Object.entries(fields).map(([k, spec]) => [k, String((typeof spec === 'object' && spec !== null ? spec.value : spec) ?? '')]))
  const rawBlob = Object.values(rawVals).filter((v) => v.trim()).join('\n')
  let tainted = rawBlob ? collectTaintReasons(taintCheckMemoryProposal({
    title: rawVals.userSummary || rawVals.summary || '', body: rawBlob, cue: rawVals.errorPreview || '', evidence: '', source, provenance
  }), reasons) : false

  let residualHit = false
  for (const [key, spec] of Object.entries(fields)) {
    const val = collapseText(typeof spec === 'object' && spec !== null ? spec.value : spec, typeof spec === 'object' && spec !== null ? spec.maxLen : 280)
    if (hasResidualSecret(val)) residualHit = true
    cleaned[key] = val
  }
  if (residualHit) reasons.push('RESIDUAL_SECRET')
  if (!tainted && !residualHit) {
    const cleanedBlob = Object.values(cleaned).filter(Boolean).join('\n')
    if (cleanedBlob) tainted = collectTaintReasons(taintCheckMemoryProposal({
      title: cleaned.userSummary || cleaned.summary || '', body: cleanedBlob, cue: cleaned.errorPreview || '', evidence: '', source, provenance
    }), reasons)
  }
  const withheld = tainted || residualHit
  if (withheld) for (const key of Object.keys(cleaned)) cleaned[key] = ''
  return { fields: cleaned, withheld, withheldReasons: reasons }
}

function sanitizeChangedFiles(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const out = []
  const seen = new Set()
  for (const item of rawList) {
    const clean = collapseText(typeof item === 'string' ? item : item?.path || item?.file || '', 512)
    if (!clean || hasResidualSecret(clean) || seen.has(clean)) continue
    if (taintCheckMemoryProposal({ body: clean, source: EVENT_DISTILL_ORIGIN }).tainted) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_CHANGED_FILES) break
  }
  return out
}

function extractConceptTokens(raw, maxTokens = 4) {
  const norm = String(raw || '').toLowerCase().replace(/\[redacted[^\]]*\]/gi, ' ').replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim()
  if (!norm) return []
  const seen = new Set()
  const tokens = []
  for (const m of norm.matchAll(/[a-z0-9]{3,}/g)) {
    const tok = m[0]
    if (!CONCEPT_STOPWORDS.has(tok) && !/^\d+$/.test(tok) && !seen.has(tok)) { seen.add(tok); tokens.push(tok) }
  }
  for (const m of norm.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0]
    const parts = seg.length === 2 ? [seg] : Array.from({ length: seg.length - 1 }, (_, i) => seg.slice(i, i + 2))
    for (const part of parts) { if (!seen.has(part)) { seen.add(part); tokens.push(part) } }
  }
  tokens.sort()
  return tokens.slice(0, maxTokens)
}

function extractRecordSeq(record, fallbackSeq) {
  const n = Number(record?.seq)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : Math.max(0, Math.floor(fallbackSeq || 0))
}

function extractRecordTs(record) {
  for (const raw of [record?.ts, record?.timestamp, record?.createdAt]) {
    if (raw === null || raw === undefined || raw === '') continue
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
    if (typeof raw === 'string') {
      const asNum = Number(raw)
      if (Number.isFinite(asNum) && asNum >= 0) return asNum
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return 0
}

const formatEvidenceRef = (threadId, s, e) => (s === e ? `ev:${threadId}@seq:${s}` : `ev:${threadId}@seq:${s}-${e}`)
const normalizeTitleKey = (raw) => String(raw || '').toLowerCase().replace(/[\[\]()（）【】「」"'`.,:;!?，。：；！？/\\_-]+/g, ' ').replace(/\s+/g, ' ').trim()
const isGenericTitle = (norm) => !norm || norm.length < 6 || GENERIC_TITLES.has(norm) || /^(?:fh|step|task|job|worker)\s*[0-9_-]+$/i.test(norm)

function titlesOverlap(a, b) {
  const normA = normalizeTitleKey(a)
  const normB = normalizeTitleKey(b)
  if (!normA || !normB) return false
  if (normA === normB) return !isGenericTitle(normA)
  const tokA = new Set(extractConceptTokens(normA, 16))
  const tokB = new Set(extractConceptTokens(normB, 16))
  if (!tokA.size || !tokB.size) return false
  let shared = 0
  for (const t of tokA) if (tokB.has(t)) shared += 1
  return shared >= 2 && shared / (tokA.size + tokB.size - shared) >= 0.4
}

function isEmptyOutputEvent(type, payload) {
  if (!EMPTY_OUTPUT_TYPES.has(type)) return false
  return String(payload?.text ?? payload?.output ?? payload?.stdout ?? payload?.summary ?? payload?.content ?? '').trim().length === 0
}

function isNoiseEvent(ev, dedup) {
  const type = String(ev?.type || '').trim()
  if (!type) return true
  const payload = isPlain(ev?.payload) ? ev.payload : {}
  if (HIGH_SIGNAL_TYPE_SET.has(type)) return false
  if (NOISE_TYPE_SET.has(type) || NOISE_TYPE_PATTERN.test(type) || isEmptyOutputEvent(type, payload)) return true
  if (type === 'turn.started' && ev.turnId) {
    const k = String(ev.turnId)
    if (dedup.startedTurns.has(k)) return true
    dedup.startedTurns.add(k)
  }
  if (TURN_END_TYPES.has(type) && ev.turnId) {
    const k = String(ev.turnId)
    if (dedup.endedTurns.has(k)) return true
    dedup.endedTurns.add(k)
  }
  return false
}

// --- Cursor Sidecar ---

export function getExportCursorPath(threadDir) {
  return path.join(path.resolve(String(threadDir || '')), EVENTS_SUBDIR, BRIDGE_CURSOR_FILENAME)
}

function isValidCursorObject(obj, expectedThreadId = null) {
  if (!isPlain(obj) || obj.version !== BRIDGE_CURSOR_VERSION) return false
  if (typeof obj.threadId !== 'string' || !obj.threadId || obj.threadId.length > 128) return false
  if (expectedThreadId && obj.threadId !== expectedThreadId) return false
  if (obj.sourceMode !== 'legacy' && obj.sourceMode !== 'segmented') return false
  if (!isNonNegInt(obj.lastSeq) || !isNonNegInt(obj.lastByteOffset)) return false
  if (typeof obj.headHash !== 'string' || (obj.headHash !== '' && !SHA256_RE.test(obj.headHash))) return false
  if (!isNonNegInt(obj.exportedTurns) || !isNonNegInt(obj.exportedSignals) || !isNonNegInt(obj.withheldCount)) return false
  return typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
}

export function loadExportCursor(threadDir, { expectedThreadId = null } = {}) {
  if (!threadDir || typeof threadDir !== 'string') return null
  const resolvedDir = path.resolve(threadDir)
  const cursorPath = getExportCursorPath(resolvedDir)
  rejectSymlinkSync(resolvedDir)
  rejectSymlinkSync(path.dirname(cursorPath))
  rejectSymlinkSync(cursorPath)
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPath, 'utf8'))
    return isValidCursorObject(parsed, expectedThreadId) ? parsed : null
  } catch (err) {
    if (err?.code === 'ERR_SYMLINK') throw err
    return null
  }
}

// --- Legacy Bounded Forward Stream Reader & Segmented Reader ---

async function readHeadHashAsync(fh, len) {
  if (len <= 0) return ''
  const buf = Buffer.allocUnsafe(len)
  let total = 0
  while (total < len) {
    const r = await fh.read(buf, total, len - total, total)
    if (!r || r.bytesRead <= 0) break
    total += r.bytesRead
  }
  return total > 0 ? sha256Hex(buf.subarray(0, total)) : ''
}

async function scanLegacyEventsAsync(eventsPath, { existingCursor, forceRebuild, chunkBytes, maxLineBytes }) {
  await rejectSymlinkAsync(eventsPath)
  if (!(await fsp.lstat(eventsPath)).isFile()) throw makeError('ERR_INVALID_SOURCE', `Not a regular file: ${eventsPath}`)

  const fh = await fsp.open(eventsPath, fs.constants.O_RDONLY | OPEN_NOFOLLOW)
  try {
    const fileSize = Number((await fh.stat()).size) || 0
    let startOffset = 0
    let rebuilt = true
    let incremental = false
    let resetReason = forceRebuild ? 'force_rebuild' : null

    if (existingCursor && !forceRebuild) {
      if (existingCursor.sourceMode !== 'legacy') resetReason = 'source_mode_changed'
      else if (fileSize < existingCursor.lastByteOffset) resetReason = 'truncated'
      else if (existingCursor.lastByteOffset > 0) {
        const currentHead = await readHeadHashAsync(fh, Math.min(existingCursor.lastByteOffset, HEAD_HASH_BYTES))
        if (currentHead !== existingCursor.headHash) resetReason = 'head_hash_mismatch'
        else if (fileSize === existingCursor.lastByteOffset) {
          return { events: [], bytesRead: 0, committedOffset: fileSize, headHash: currentHead, rebuilt: false, incremental: true, resetReason: null, noDelta: true }
        } else {
          startOffset = existingCursor.lastByteOffset; rebuilt = false; incremental = true
        }
      } else if (fileSize === 0) {
        return { events: [], bytesRead: 0, committedOffset: 0, headHash: '', rebuilt: false, incremental: true, resetReason: null, noDelta: true }
      } else {
        startOffset = 0; rebuilt = false; incremental = true
      }
    }

    const events = []
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1024, fileSize - startOffset)))
    let carry = Buffer.alloc(0)
    let carryOversized = false
    let offset = startOffset
    let committed = startOffset
    let bytesRead = 0

    while (offset < fileSize) {
      const r = await fh.read(buf, 0, Math.min(buf.length, fileSize - offset), offset)
      const n = r?.bytesRead || 0
      if (n <= 0) break
      bytesRead += n
      const slice = buf.subarray(0, n)
      let pos = 0
      while (pos < slice.length) {
        const nl = slice.indexOf(0x0a, pos)
        if (nl === -1) break
        const seg = slice.subarray(pos, nl)
        if (!carryOversized && carry.length + seg.length <= maxLineBytes) {
          const trimmed = (carry.length === 0 ? seg : Buffer.concat([carry, seg])).toString('utf8').trim()
          if (trimmed) {
            try {
              const parsed = JSON.parse(trimmed)
              if (isPlain(parsed) && typeof parsed.type === 'string' && parsed.type.trim()) events.push(parsed)
            } catch { /* skip corrupt line */ }
          }
        }
        committed = offset + nl + 1
        carry = Buffer.alloc(0)
        carryOversized = false
        pos = nl + 1
      }
      if (pos < slice.length && !carryOversized) {
        const rem = slice.subarray(pos)
        if (carry.length + rem.length > maxLineBytes) { carryOversized = true; carry = Buffer.alloc(0) }
        else carry = carry.length === 0 ? Buffer.from(rem) : Buffer.concat([carry, rem])
      }
      offset += n
    }

    const headHash = committed > 0 ? await readHeadHashAsync(fh, Math.min(committed, HEAD_HASH_BYTES)) : ''
    return { events, bytesRead, committedOffset: committed, headHash, rebuilt, incremental, resetReason, noDelta: false }
  } finally {
    await fh.close()
  }
}

function computeManifestHeadHash(manifest) {
  const first = manifest?.segments?.[0]
  if (!first) return ''
  return sha256Hex(Buffer.from(`${manifest.threadId}:${first.id}:${first.seqStart ?? ''}:${first.tsMin ?? ''}`, 'utf8'))
}

function getManifestMaxSeq(manifest) {
  let maxSeq = 0
  for (const seg of manifest?.segments || []) {
    if (typeof seg.seqEnd === 'number' && Number.isFinite(seg.seqEnd) && seg.seqEnd > maxSeq) maxSeq = Math.floor(seg.seqEnd)
  }
  return maxSeq
}

function scanSegmentedEvents(threadDir, { existingCursor, forceRebuild }) {
  const manifest = loadManifest(threadDir)
  if (!manifest) return { events: [], bytesRead: 0, headHash: '', rebuilt: false, incremental: false, resetReason: null, noDelta: true }

  const headHash = computeManifestHeadHash(manifest)
  const maxManifestSeq = getManifestMaxSeq(manifest)
  let sinceSeq = null
  let rebuilt = true
  let incremental = false
  let resetReason = forceRebuild ? 'force_rebuild' : null

  if (existingCursor && !forceRebuild) {
    if (existingCursor.sourceMode !== 'segmented') resetReason = 'source_mode_changed'
    else if (existingCursor.headHash && headHash && existingCursor.headHash !== headHash) resetReason = 'head_hash_mismatch'
    else if (maxManifestSeq < existingCursor.lastSeq) resetReason = 'manifest_truncated'
    else { rebuilt = false; incremental = true; sinceSeq = existingCursor.lastSeq + 1 }
  }

  let bytesRead = 0
  const queryOpts = { ...(sinceSeq !== null ? { sinceSeq } : {}), onStats: (s) => { bytesRead = Number(s?.bytesRead) || 0 } }
  const rawEvents = querySegmentedEvents(threadDir, queryOpts)
  const events = sinceSeq !== null ? rawEvents.filter((ev) => ev?.seq === undefined || ev?.seq === null || Number(ev.seq) >= sinceSeq) : rawEvents
  return { events, bytesRead, headHash, rebuilt, incremental, resetReason, noDelta: events.length === 0 && incremental }
}

// --- Turn Episode Aggregation & High-Signal Extraction ---

function resolveTurnStatus(type, payload) {
  const raw = String(payload?.status || '').trim().toLowerCase()
  if (raw === 'failed' || raw === 'cancelled' || raw === 'interrupted' || raw === 'completed') return raw
  if (type === 'turn.failed') return 'failed'
  if (type === 'turn.cancelled') return 'cancelled'
  if (type === 'turn.interrupted') return 'interrupted'
  return 'completed'
}

const createTurnBuilder = (threadId, turnId, seq, ts) => ({
  threadId, turnId, seqStart: seq, seqEnd: seq, tsStart: ts, tsEnd: ts,
  worktreePath: '', agentId: '', vendor: '', status: 'open',
  userSummaryRaw: '', outcomeSummaryRaw: '', errorPreviewRaw: '',
  changedFilesRaw: [], toolCount: 0,
  stepKeys: new Set(), stepAnonCount: 0, failedStepKeys: new Set(), failedStepAnonCount: 0
})

function finalizeTurnEpisode(b) {
  const stepCount = b.stepKeys.size + b.stepAnonCount
  const failedSteps = b.failedStepKeys.size + b.failedStepAnonCount
  const gated = gateTextBundle({
    userSummary: { value: b.userSummaryRaw, maxLen: 280 },
    outcomeSummary: { value: b.outcomeSummaryRaw, maxLen: 360 },
    errorPreview: { value: b.errorPreviewRaw, maxLen: 240 }
  })
  return {
    kind: 'turn_episode', app: 'conductor', threadId: b.threadId, turnId: b.turnId,
    seqStart: b.seqStart, seqEnd: b.seqEnd, evidenceRef: formatEvidenceRef(b.threadId, b.seqStart, b.seqEnd),
    tsStart: b.tsStart, tsEnd: b.tsEnd, worktreePath: b.worktreePath,
    agentId: collapseText(b.agentId, 80), vendor: collapseText(b.vendor, 80),
    status: b.status === 'open' ? (failedSteps > 0 ? 'partial_failure' : 'open') : b.status,
    userSummary: gated.fields.userSummary, outcomeSummary: gated.fields.outcomeSummary, errorPreview: gated.fields.errorPreview,
    changedFiles: gated.withheld ? [] : sanitizeChangedFiles(b.changedFilesRaw),
    toolCount: b.toolCount, stepCount, failedSteps, withheld: gated.withheld
  }
}

function buildDreamSignal({ threadId, turnId, eventType, seqStart, seqEnd, ts, worktreePath, summaryRaw, errorRaw, provenance = '' }) {
  const gated = gateTextBundle(
    { summary: { value: summaryRaw, maxLen: 280 }, errorPreview: { value: errorRaw, maxLen: 240 } },
    { source: EVENT_DISTILL_ORIGIN, provenance }
  )
  const conceptTokens = gated.withheld ? [] : extractConceptTokens(`${gated.fields.summary} ${gated.fields.errorPreview}`, 4)
  return {
    kind: 'dream_signal', origin: EVENT_DISTILL_ORIGIN, app: 'conductor', threadId,
    turnId: turnId ? String(turnId).slice(0, 128) : null, eventType,
    seqStart, seqEnd, evidenceRef: formatEvidenceRef(threadId, seqStart, seqEnd), ts, worktreePath,
    conceptTokens, conceptKey: conceptTokens.length > 0 ? conceptTokens.join('_') : 'general',
    summary: gated.fields.summary, errorPreview: gated.fields.errorPreview,
    withheld: gated.withheld, ...(gated.withheld ? { withheldReasons: gated.withheldReasons } : {}),
    authority: false, status: 'unconfirmed'
  }
}

function matchFailureForRecovery(failuresByWt, wt, okMeta) {
  const list = failuresByWt.get(wt)
  if (!list || list.length === 0) return null
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const f = list[i]
    const keyMatch = okMeta.pillKey && f.pillKey && okMeta.pillKey === f.pillKey
    const lineageMatch =
      (okMeta.retryOfJobId && f.jobId && okMeta.retryOfJobId === f.jobId) ||
      (okMeta.taskId && f.taskId && okMeta.taskId === f.taskId) ||
      (okMeta.retryLineageId && f.retryLineageId && okMeta.retryLineageId === f.retryLineageId)
    if (keyMatch || lineageMatch || titlesOverlap(f.title, okMeta.title)) {
      list.splice(i, 1)
      return f
    }
  }
  return null
}

function extractEpisodesAndSignals(rawEvents, threadId, baseSeq) {
  const dedup = { startedTurns: new Set(), endedTurns: new Set() }
  const turns = []
  const signals = []
  const unmatchedFailuresByWt = new Map()
  let current = null
  let noiseDropped = 0
  let maxSeq = baseSeq
  let withheldCount = 0

  const flushCurrent = () => {
    if (!current) return
    const ep = finalizeTurnEpisode(current)
    if (ep.withheld) withheldCount += 1
    turns.push(ep)
    current = null
  }

  for (let i = 0; i < rawEvents.length; i += 1) {
    const ev = rawEvents[i]
    const seq = extractRecordSeq(ev, maxSeq + 1)
    if (seq > maxSeq) maxSeq = seq
    if (isNoiseEvent(ev, dedup)) { noiseDropped += 1; continue }

    const type = String(ev.type).trim()
    const ts = extractRecordTs(ev)
    const p = isPlain(ev.payload) ? ev.payload : {}
    const wt = normalizeWorktreePath(ev.worktreePath || p.worktreePath || '')
    const rawTurnId = ev.turnId ? String(ev.turnId).trim().slice(0, 128) : ''

    if (type === 'turn.started') { if (current) flushCurrent(); current = createTurnBuilder(threadId, rawTurnId || `turn_${seq}`, seq, ts) }
    else if (!current) current = createTurnBuilder(threadId, rawTurnId || `turn_${seq}`, seq, ts)
    else if (rawTurnId && current.turnId !== rawTurnId) { flushCurrent(); current = createTurnBuilder(threadId, rawTurnId, seq, ts) }

    if (seq < current.seqStart) current.seqStart = seq
    if (seq > current.seqEnd) current.seqEnd = seq
    if (current.tsStart === 0 && ts > 0) current.tsStart = ts
    if (ts > current.tsEnd) current.tsEnd = ts
    if (!current.worktreePath && wt) current.worktreePath = wt
    if (!current.agentId) current.agentId = String(p.agentId || p.fromAgentId || p.brainId || ev.agentId || '')
    if (!current.vendor) current.vendor = String(p.vendor || p.nextVendor || p.modelProvider || ev.vendor || '')

    if (type === 'turn.started') {
      const userText = p.userText || p.prompt || p.message || p.title || ev.userText || ''
      if (userText && !current.userSummaryRaw) current.userSummaryRaw = String(userText)
    }
    if (type.startsWith('tool.')) current.toolCount += 1
    else if (Number.isFinite(Number(p.toolCount)) && Number(p.toolCount) > 0) current.toolCount += Math.floor(Number(p.toolCount))
    if (Array.isArray(p.changedFiles)) current.changedFilesRaw.push(...p.changedFiles)

    const stepKey = String(p.pillKey || p.jobId || p.stepId || '').trim()
    if (STEP_TRACK_TYPES.has(type)) {
      if (stepKey) current.stepKeys.add(stepKey)
      else current.stepAnonCount += 1
      if (type === 'step.failed') {
        if (stepKey) current.failedStepKeys.add(stepKey)
        else current.failedStepAnonCount += 1
      }
    }

    const summaryText = p.summary || p.outcome || p.result || p.title || p.message || p.skillName || ''
    const errorText = p.error || p.reason || p.emptyReason || p.failoverNote || ''
    if (type === 'step.completed' && summaryText) current.outcomeSummaryRaw = String(summaryText)
    if ((type === 'step.failed' || type === 'turn.failed' || type === 'job.stalled') && errorText) current.errorPreviewRaw = String(errorText)

    const resolvedWt = wt || current.worktreePath
    if (HIGH_SIGNAL_TYPE_SET.has(type)) {
      const sig = buildDreamSignal({
        threadId, turnId: current.turnId, eventType: type, seqStart: seq, seqEnd: seq, ts,
        worktreePath: resolvedWt, summaryRaw: summaryText || type, errorRaw: errorText,
        provenance: String(p.source || p.provenance || '')
      })
      if (sig.withheld) withheldCount += 1
      signals.push(sig)
      if (type === 'step.failed' && resolvedWt) {
        const list = unmatchedFailuresByWt.get(resolvedWt) || []
        list.push({
          seq, ts, turnId: current.turnId,
          pillKey: String(p.pillKey || p.jobId || '').trim(),
          jobId: String(p.jobId || '').trim(),
          taskId: String(p.taskId || '').trim(),
          retryLineageId: String(p.retryLineageId || '').trim(),
          title: String(p.title || summaryText || '').trim(),
          errorText: String(errorText || '')
        })
        unmatchedFailuresByWt.set(resolvedWt, list)
      }
    }

    if (type === 'step.completed' && resolvedWt && unmatchedFailuresByWt.has(resolvedWt)) {
      const matched = matchFailureForRecovery(unmatchedFailuresByWt, resolvedWt, {
        pillKey: String(p.pillKey || p.jobId || '').trim(),
        retryOfJobId: String(p.retryOfJobId || '').trim(),
        taskId: String(p.taskId || '').trim(),
        retryLineageId: String(p.retryLineageId || '').trim(),
        title: String(p.title || summaryText || '').trim()
      })
      if (matched) {
        const recSig = buildDreamSignal({
          threadId, turnId: current.turnId, eventType: 'failure_recovery', seqStart: matched.seq, seqEnd: seq, ts,
          worktreePath: resolvedWt, summaryRaw: `Recovered: ${p.title || matched.title || 'step'}`,
          errorRaw: matched.errorText, provenance: String(p.source || p.provenance || '')
        })
        if (recSig.withheld) withheldCount += 1
        signals.push(recSig)
      }
    }

    if (TURN_END_TYPES.has(type)) {
      current.status = resolveTurnStatus(type, p)
      if (summaryText) current.outcomeSummaryRaw = String(summaryText)
      if (errorText) current.errorPreviewRaw = String(errorText)
      flushCurrent()
    }
  }

  flushCurrent()
  return { turns, signals, noiseDropped, maxSeq, withheldCount }
}

// --- Cross-Thread Independence Clustering ---

export function buildDreamSignalSummary(signals = [], options = {}) {
  const minIndependentThreads = clampInt(options.minIndependentThreads, 1, 100, DEFAULT_MIN_INDEPENDENT_THREADS)
  const list = Array.isArray(signals) ? signals : []
  const clustersMap = new Map()
  let withheldSignals = 0

  for (const sig of list) {
    if (!sig || typeof sig !== 'object') continue
    if (sig.withheld) withheldSignals += 1
    const wt = normalizeWorktreePath(sig.worktreePath)
    const eventType = String(sig.eventType || 'unknown').trim() || 'unknown'
    const conceptTokens = Array.isArray(sig.conceptTokens) && sig.conceptTokens.length > 0
      ? sig.conceptTokens.slice(0, 4).sort()
      : extractConceptTokens(`${sig.summary || ''} ${sig.errorPreview || ''}`, 4)
    const conceptKey = String(sig.conceptKey || '').trim() || (conceptTokens.length > 0 ? conceptTokens.join('_') : 'general')
    const clusterKey = `${wt || '<no-worktree>'}::${eventType}::${conceptKey}`

    let bucket = clustersMap.get(clusterKey)
    if (!bucket) {
      bucket = { clusterKey, worktreePath: wt, eventType, conceptKey, conceptTokens, signalCount: 0, withheldCount: 0, threadSet: new Set(), evidenceRefs: [], evidenceSeen: new Set() }
      clustersMap.set(clusterKey, bucket)
    }
    bucket.signalCount += 1
    if (sig.withheld) bucket.withheldCount += 1
    else if (sig.threadId) bucket.threadSet.add(String(sig.threadId))
    if (sig.evidenceRef && !bucket.evidenceSeen.has(sig.evidenceRef) && bucket.evidenceRefs.length < MAX_EVIDENCE_REFS) {
      bucket.evidenceSeen.add(sig.evidenceRef)
      bucket.evidenceRefs.push(String(sig.evidenceRef))
    }
  }

  const clusters = Array.from(clustersMap.values()).map((b) => {
    const distinctThreads = Array.from(b.threadSet).sort()
    return {
      clusterKey: b.clusterKey, worktreePath: b.worktreePath, eventType: b.eventType,
      conceptKey: b.conceptKey, conceptTokens: b.conceptTokens,
      signalCount: b.signalCount, withheldCount: b.withheldCount,
      distinctThreads, independentThreadCount: distinctThreads.length, evidenceRefs: b.evidenceRefs,
      distillReady: distinctThreads.length >= minIndependentThreads, minIndependentThreads,
      authority: false, status: 'unconfirmed'
    }
  })

  clusters.sort((a, b) =>
    (a.distillReady !== b.distillReady ? (a.distillReady ? -1 : 1) : 0) ||
    (b.independentThreadCount - a.independentThreadCount) ||
    (b.signalCount - a.signalCount) || a.clusterKey.localeCompare(b.clusterKey)
  )

  return {
    totalSignals: list.length, withheldSignals, clusterCount: clusters.length,
    distillReadyCount: clusters.filter((c) => c.distillReady).length, minIndependentThreads,
    authority: false, status: 'unconfirmed', clusters
  }
}

// --- Main Export APIs ---

export async function exportThreadEventsToBridge(threadDir, options = {}) {
  if (!threadDir || typeof threadDir !== 'string') throw makeError('ERR_INVALID_THREAD_DIR', 'threadDir must be a non-empty string')
  const resolvedDir = path.resolve(threadDir)
  const threadId = String(options.threadId || path.basename(resolvedDir)).trim().slice(0, 128) || 'default'
  const persist = options.persist === true
  const forceRebuild = options.forceRebuild === true
  const chunkBytes = clampInt(options.chunkBytes, 1024, 4 * 1024 * 1024, DEFAULT_CHUNK_BYTES)
  const maxLineBytes = clampInt(options.maxLineBytes, 1024, 8 * 1024 * 1024, DEFAULT_MAX_LINE_BYTES)
  const minIndependentThreads = clampInt(options.minIndependentThreads, 1, 100, DEFAULT_MIN_INDEPENDENT_THREADS)

  await rejectSymlinkAsync(resolvedDir)
  const eventsDir = path.join(resolvedDir, EVENTS_SUBDIR)
  await rejectSymlinkAsync(eventsDir)
  const cursorPath = getExportCursorPath(resolvedDir)
  await rejectSymlinkAsync(cursorPath)

  const existingCursor = loadExportCursor(resolvedDir, { expectedThreadId: threadId })
  const sidecar = loadThreadSidecarIndex(resolvedDir, { expectedThreadId: threadId })
  const sidecarHint = sidecar ? { sourceMode: sidecar.sourceMode, totalEvents: sidecar.totalEvents } : null

  await rejectSymlinkAsync(path.join(eventsDir, MANIFEST_FILENAME))
  const segmented = hasSegmentedEvents(resolvedDir)
  const sourceMode = segmented ? 'segmented' : 'legacy'

  let scanResult
  if (segmented) {
    scanResult = scanSegmentedEvents(resolvedDir, { existingCursor, forceRebuild })
  } else {
    const legacyPath = path.join(resolvedDir, 'events.jsonl')
    await rejectSymlinkAsync(legacyPath)
    let hasLegacy = false
    try { hasLegacy = (await fsp.lstat(legacyPath)).isFile() } catch (err) { if (err?.code !== 'ENOENT') throw err }
    scanResult = hasLegacy
      ? await scanLegacyEventsAsync(legacyPath, { existingCursor, forceRebuild, chunkBytes, maxLineBytes })
      : { events: [], bytesRead: 0, committedOffset: 0, headHash: '', rebuilt: false, incremental: false, resetReason: null, noDelta: true }
  }

  const baseSeq = scanResult.rebuilt ? 0 : (existingCursor?.lastSeq || 0)
  const extracted = scanResult.events.length > 0
    ? extractEpisodesAndSignals(scanResult.events, threadId, baseSeq)
    : { turns: [], signals: [], noiseDropped: 0, maxSeq: baseSeq, withheldCount: 0 }

  const cursor = {
    version: BRIDGE_CURSOR_VERSION, threadId, sourceMode, lastSeq: extracted.maxSeq,
    lastByteOffset: sourceMode === 'legacy' ? (scanResult.committedOffset ?? 0) : 0,
    headHash: scanResult.headHash || '',
    exportedTurns: (scanResult.rebuilt ? 0 : (existingCursor?.exportedTurns || 0)) + extracted.turns.length,
    exportedSignals: (scanResult.rebuilt ? 0 : (existingCursor?.exportedSignals || 0)) + extracted.signals.length,
    withheldCount: (scanResult.rebuilt ? 0 : (existingCursor?.withheldCount || 0)) + extracted.withheldCount,
    updatedAt: Date.now()
  }

  let persisted = false
  if (persist) { await writeFileAtomicPrivateAsync(cursorPath, `${JSON.stringify(cursor, null, 2)}\n`); persisted = true }

  return {
    ok: true, threadId, threadDir: resolvedDir, cursorPath, sourceMode, persisted,
    rebuilt: scanResult.rebuilt, incremental: scanResult.incremental, resetReason: scanResult.resetReason,
    bytesRead: scanResult.bytesRead, eventsScanned: scanResult.events.length, noiseDropped: extracted.noiseDropped,
    turns: extracted.turns, signals: extracted.signals, withheldCount: extracted.withheldCount,
    cursor, dreamSummary: buildDreamSignalSummary(extracted.signals, { minIndependentThreads }), sidecarHint
  }
}

export async function exportAllThreadsToBridge(threadsBaseDir, options = {}) {
  if (!threadsBaseDir || typeof threadsBaseDir !== 'string') throw makeError('ERR_INVALID_BASE_DIR', 'threadsBaseDir must be a non-empty string')
  const resolvedBase = path.resolve(threadsBaseDir)
  await rejectSymlinkAsync(resolvedBase)
  const minIndependentThreads = clampInt(options.minIndependentThreads, 1, 100, DEFAULT_MIN_INDEPENDENT_THREADS)
  const filterThread = options.threadId ? String(options.threadId).trim() : null
  const entries = await fsp.readdir(resolvedBase, { withFileTypes: true })
  const threadResults = []
  const turns = []
  const signals = []
  const errors = []
  let withheldCount = 0
  let bytesRead = 0
  let eventsScanned = 0
  let noiseDropped = 0

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (filterThread && entry.name !== filterThread) continue
    const threadDir = path.join(resolvedBase, entry.name)
    try {
      await rejectSymlinkAsync(threadDir)
      if (!fs.existsSync(path.join(threadDir, 'events.jsonl')) && !hasSegmentedEvents(threadDir)) continue
      const res = await exportThreadEventsToBridge(threadDir, { ...options, threadId: entry.name })
      threadResults.push(res)
      turns.push(...res.turns)
      signals.push(...res.signals)
      withheldCount += res.withheldCount
      bytesRead += res.bytesRead
      eventsScanned += res.eventsScanned
      noiseDropped += res.noiseDropped
    } catch (err) {
      errors.push({ threadId: entry.name, code: err?.code || 'ERR_EXPORT', message: err?.message || String(err) })
    }
  }

  return {
    ok: errors.length === 0,
    threadsBaseDir: resolvedBase,
    persisted: options.persist === true,
    threadCount: threadResults.length,
    bytesRead,
    eventsScanned,
    noiseDropped,
    withheldCount,
    turns,
    signals,
    dreamSummary: buildDreamSignalSummary(signals, { minIndependentThreads }),
    threads: threadResults,
    errors
  }
}

export async function writeMemfwBridgeExportFiles(outputDir, exportResult, options = {}) {
  if (!outputDir || typeof outputDir !== 'string') throw makeError('ERR_INVALID_OUTPUT_DIR', 'outputDir must be a non-empty string')
  const resolvedOut = path.resolve(outputDir)
  await rejectSymlinkAsync(resolvedOut)
  await fsp.mkdir(resolvedOut, { recursive: true, mode: 0o700 })
  await rejectSymlinkAsync(resolvedOut)

  const turns = Array.isArray(exportResult?.turns) ? exportResult.turns : []
  const signals = Array.isArray(exportResult?.signals) ? exportResult.signals : []
  const dreamSummary = exportResult?.dreamSummary || buildDreamSignalSummary(signals, options)

  const turnsPath = path.join(resolvedOut, 'conductor-turns.jsonl')
  const signalsPath = path.join(resolvedOut, 'dream-signals.jsonl')
  const clustersPath = path.join(resolvedOut, 'dream-clusters.json')

  await writeFileAtomicPrivateAsync(turnsPath, turns.length ? `${turns.map((t) => JSON.stringify(t)).join('\n')}\n` : '')
  await writeFileAtomicPrivateAsync(signalsPath, signals.length ? `${signals.map((s) => JSON.stringify(s)).join('\n')}\n` : '')
  await writeFileAtomicPrivateAsync(clustersPath, `${JSON.stringify(dreamSummary, null, 2)}\n`)

  return {
    ok: true,
    outputDir: resolvedOut,
    files: { turnsPath, signalsPath, clustersPath, dreamSummaryPath: clustersPath },
    counts: {
      turns: turns.length,
      signals: signals.length,
      withheldCount: exportResult?.withheldCount ?? signals.filter((s) => s?.withheld).length,
      distillReadyCount: dreamSummary.distillReadyCount
    }
  }
}
