/**
 * orchestrator/prefix-ledger.mjs — Content-Addressed Prefix Ledger & Epoch Compaction (v12.1)
 *
 * Pure deterministic module (zero LLM calls, zero filesystem I/O, pure Node.js 20+ ESM).
 *
 * Replaces per-turn sliding-window mutation (which busts LLM KV / prompt caches on every
 * single step once `toolMessages > keepRecentResults`) with immutable **epoch compaction**:
 *   1. Between two epoch freezes, historical messages remain byte-for-byte identical
 *      (`prefixPreserved: true`, `prefixMutated: false`, verified by SHA-256).
 *   2. Only when unfrozen early tool messages beyond `keepRecentResults` reach `epochSize`
 *      (default 6) OR `triggerChars` (default 18000) does a single batch freeze occur.
 *   3. Frozen tool outputs are compacted into structured, verifiable summaries preserving
 *      deterministic anchors (`header`, `origChars`, `exitCode`, `receiptSha256`, `verdict`,
 *      `changedFilesCount`, `logPath`) and are strictly idempotent (never re-mutated).
 */

import crypto from 'node:crypto'

export const DEFAULT_PREFIX_KEEP_RECENT = 4
export const DEFAULT_PREFIX_EPOCH_SIZE = 6
export const DEFAULT_PREFIX_TRIGGER_CHARS = 18000

const TOOL_MESSAGE_PREFIX_RE = /^\[(?:BASH|BOARD|MEMORY|TOOL|FLEET|VERIFY|DISPATCH_ERROR)\b/

const EXIT_CODE_RE = /(?:^|[\s[|,;(])(?:exit(?:_?code)?|exitCode)\s*[=:]\s*(-?\d+)\b/i
const RECEIPT_SHA_KV_RE = /(?:"?receipt_?sha(?:256)?"?\s*[:=]\s*"?([a-f0-9]{8,64})"?)/i
const RECEIPT_SHA_VERIFY_RE = /\bsa-verify:[A-Z_]+\s+#([a-f0-9]{8,64})\b/i
const EXPLICIT_VERDICT_RE =
  /(?:"?(?:review_?)?verdict"?\s*[:=]\s*"?(CHANGES_REQUESTED|REQUEST_CHANGES|APPROVE_WITH_NITS|APPROVED|APPROVE|REJECTED|REJECT|PASSED|PASS|FAILED|FAIL)"?)/i
const VERIFY_VERDICT_RE = /\bsa-verify:(PASS|FAIL|WARN|SKIPPED)\b/i
const STANDALONE_VERDICT_RE = /(?:^|[\s*[(])(CHANGES_REQUESTED|APPROVED|REJECTED|PASS|FAIL)(?=$|[\s*\]) ,.:;])/m
const CHANGED_FILES_COUNT_KV_RE = /(?:"?changed_?files_?count"?\s*[:=]\s*(\d+))/i
const CHANGED_FILES_STAT_RE = /\b(\d+)\s+files?\s+changed\b/i
const LOG_SAVED_RE = /full log saved to\s+([^\]\r\n]+)/i
const LOG_HINT_RE = /full log:\s*([^\]|\r\n]+)/i
const LOG_PATH_KV_RE = /(?:"?log_?path"?\s*[:=]\s*"?([^"\s\]|,\r\n]+)"?)/i

function normalizeNonNegInt(raw, fallback) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.floor(n))
}

function normalizePosInt(raw, fallback) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.floor(n)
}

function normalizeVerdictToken(raw) {
  const tok = String(raw || '').trim().toUpperCase()
  if (!tok) return null
  if (tok === 'PASSED') return 'PASS'
  if (tok === 'FAILED') return 'FAIL'
  if (tok === 'APPROVE' || tok === 'APPROVE_WITH_NITS') return 'APPROVED'
  if (tok === 'REQUEST_CHANGES') return 'CHANGES_REQUESTED'
  if (tok === 'REJECT') return 'REJECTED'
  return tok
}

export function isCompactableToolMessage(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (msg.role !== 'user' || msg._isGrounding) return false
  if (typeof msg.content !== 'string' || !msg.content) return false
  return TOOL_MESSAGE_PREFIX_RE.test(msg.content)
}

/**
 * Create a fresh, JSON-serializable Prefix Ledger state.
 */
export function createPrefixLedgerState() {
  return {
    version: 1,
    epoch: 0,
    frozenIndices: [],
    frozenSnapshots: [],
    prefixSha256: null,
    lastPrefixLength: 0,
    totalCompactedMessages: 0,
    totalCompactedChars: 0,
    compactionCount: 0,
    preservedTurns: 0,
    mutatedTurns: 0,
    totalToolTurns: 0,
    lastTurnPrefixMutated: false,
    lastTurnPrefixPreserved: true,
    lastEpochAt: null
  }
}

/**
 * Compute a deterministic, collision-free SHA-256 digest over the exact wire
 * representation (`role` + length-prefixed `content`) of `messages[0 .. upToIndexExclusive - 1]`.
 */
export function computeMessagesPrefixSha256(messages, upToIndexExclusive = undefined) {
  const list = Array.isArray(messages) ? messages : []
  const rawEnd =
    upToIndexExclusive === undefined || upToIndexExclusive === null
      ? list.length
      : Number(upToIndexExclusive)
  const end = Number.isFinite(rawEnd)
    ? Math.max(0, Math.min(list.length, Math.floor(rawEnd)))
    : list.length

  const hash = crypto.createHash('sha256')
  hash.update(`v1:${end}\n`)
  for (let i = 0; i < end; i += 1) {
    const m = list[i]
    const role = typeof m?.role === 'string' ? m.role : ''
    const content = typeof m?.content === 'string' ? m.content : String(m?.content ?? '')
    const byteLen = Buffer.byteLength(content, 'utf8')
    hash.update(`${i}\x1f${role}\x1f${byteLen}\x1f`)
    hash.update(content, 'utf8')
    hash.update('\x1e')
  }
  return hash.digest('hex')
}

/**
 * Deterministically extract verifiable anchors from a tool output message
 * before freezing it into a compact summary line.
 */
export function extractToolMessageAnchors(msg) {
  const content = typeof msg?.content === 'string' ? msg.content : String(msg?.content ?? '')
  const origChars = content.length
  const firstLineRaw = (content.split(/\r?\n/)[0] || '[TOOL]').trim()
  const header = firstLineRaw.length > 180 ? `${firstLineRaw.slice(0, 177)}...` : firstLineRaw

  let exitCode = null
  if (msg?._exitCode !== undefined && msg?._exitCode !== null && msg?._exitCode !== '' && Number.isFinite(Number(msg._exitCode))) {
    exitCode = Math.trunc(Number(msg._exitCode))
  } else {
    const m = content.match(EXIT_CODE_RE)
    if (m?.[1] !== undefined) exitCode = Number(m[1])
  }

  let receiptSha256 = null
  if (typeof msg?._receiptSha256 === 'string' && msg._receiptSha256.trim()) {
    receiptSha256 = msg._receiptSha256.trim()
  } else {
    const mKv = content.match(RECEIPT_SHA_KV_RE)
    const mVer = mKv ? null : content.match(RECEIPT_SHA_VERIFY_RE)
    if (mKv?.[1]) receiptSha256 = mKv[1].trim()
    else if (mVer?.[1]) receiptSha256 = mVer[1].trim()
  }

  let verdict = null
  if (typeof msg?._verdict === 'string' && msg._verdict.trim()) {
    verdict = normalizeVerdictToken(msg._verdict)
  } else if (typeof msg?._reviewVerdict === 'string' && msg._reviewVerdict.trim()) {
    verdict = normalizeVerdictToken(msg._reviewVerdict)
  } else {
    const mExp = content.match(EXPLICIT_VERDICT_RE)
    const mVer = mExp ? null : content.match(VERIFY_VERDICT_RE)
    const mStd = mExp || mVer ? null : content.match(STANDALONE_VERDICT_RE)
    const tok = mExp?.[1] || mVer?.[1] || mStd?.[1] || ''
    if (tok) verdict = normalizeVerdictToken(tok)
  }

  let changedFilesCount = null
  if (
    msg?._changedFilesCount !== undefined &&
    msg?._changedFilesCount !== null &&
    msg?._changedFilesCount !== '' &&
    Number.isFinite(Number(msg._changedFilesCount))
  ) {
    changedFilesCount = Math.max(0, Math.floor(Number(msg._changedFilesCount)))
  } else if (Array.isArray(msg?._changedFiles)) {
    changedFilesCount = msg._changedFiles.length
  } else {
    const mKv = content.match(CHANGED_FILES_COUNT_KV_RE)
    const mStat = mKv ? null : content.match(CHANGED_FILES_STAT_RE)
    if (mKv?.[1] !== undefined) changedFilesCount = Number(mKv[1])
    else if (mStat?.[1] !== undefined) changedFilesCount = Number(mStat[1])
  }

  let logPath = null
  if (typeof msg?._logPath === 'string' && msg._logPath.trim()) {
    logPath = msg._logPath.trim()
  } else {
    const mSaved = content.match(LOG_SAVED_RE)
    const mHint = mSaved ? null : content.match(LOG_HINT_RE)
    const mKv = mSaved || mHint ? null : content.match(LOG_PATH_KV_RE)
    const rawPath = mSaved?.[1] || mHint?.[1] || mKv?.[1] || ''
    if (rawPath.trim()) logPath = rawPath.trim()
  }

  return {
    header,
    origChars,
    exitCode,
    receiptSha256,
    verdict,
    changedFilesCount,
    logPath
  }
}

function formatCompactedToolMessage(anchors, epoch) {
  const parts = [`epoch=${epoch}`, `origChars=${anchors.origChars}`]
  if (anchors.exitCode !== null) parts.push(`exitCode=${anchors.exitCode}`)
  if (anchors.verdict) parts.push(`verdict=${anchors.verdict}`)
  if (anchors.receiptSha256) parts.push(`receiptSha256=${anchors.receiptSha256}`)
  if (anchors.changedFilesCount !== null) parts.push(`changedFilesCount=${anchors.changedFilesCount}`)
  if (anchors.logPath) parts.push(`full log: ${anchors.logPath}`)
  return `${anchors.header}\n[compacted earlier tool output | ${parts.join(' | ')}]`
}

function ensureLedgerState(ledgerState) {
  if (!ledgerState || typeof ledgerState !== 'object') return createPrefixLedgerState()
  if (!Array.isArray(ledgerState.frozenIndices)) ledgerState.frozenIndices = []
  if (!Array.isArray(ledgerState.frozenSnapshots)) ledgerState.frozenSnapshots = []
  if (typeof ledgerState.epoch !== 'number' || !Number.isFinite(ledgerState.epoch)) ledgerState.epoch = 0
  if (typeof ledgerState.lastPrefixLength !== 'number' || !Number.isFinite(ledgerState.lastPrefixLength)) {
    ledgerState.lastPrefixLength = 0
  }
  if (typeof ledgerState.totalCompactedMessages !== 'number') ledgerState.totalCompactedMessages = 0
  if (typeof ledgerState.totalCompactedChars !== 'number') ledgerState.totalCompactedChars = 0
  if (typeof ledgerState.compactionCount !== 'number') ledgerState.compactionCount = 0
  if (typeof ledgerState.preservedTurns !== 'number') ledgerState.preservedTurns = 0
  if (typeof ledgerState.mutatedTurns !== 'number') ledgerState.mutatedTurns = 0
  if (typeof ledgerState.totalToolTurns !== 'number') ledgerState.totalToolTurns = 0
  return ledgerState
}

/**
 * Epoch-based prefix-preserving compaction over `loopMessages`.
 *
 * Guarantees:
 * - Zero mutations between epoch boundaries (`prefixPreserved: true`, `prefixMutated: false`).
 * - Batch-freezes unfrozen early tool messages beyond `keepRecentResults` ONLY when
 *   count >= `epochSize` OR cumulative chars >= `triggerChars`.
 * - Strictly idempotent: frozen messages are never re-compacted or mutated again.
 */
export function compactWithPrefixLedger(
  loopMessages,
  ledgerState = null,
  {
    keepRecentResults = DEFAULT_PREFIX_KEEP_RECENT,
    epochSize = DEFAULT_PREFIX_EPOCH_SIZE,
    triggerChars = DEFAULT_PREFIX_TRIGGER_CHARS
  } = {}
) {
  const ledger = ensureLedgerState(ledgerState)
  if (!Array.isArray(loopMessages)) {
    return {
      compacted: false,
      compactedCount: 0,
      compactedChars: 0,
      epoch: ledger.epoch,
      prefixSha256: ledger.prefixSha256,
      prefixPreserved: true,
      prefixMutated: false,
      frozenIndices: [...ledger.frozenIndices],
      ledgerState: ledger
    }
  }

  const keepN = normalizeNonNegInt(keepRecentResults, DEFAULT_PREFIX_KEEP_RECENT)
  const batchSize = normalizePosInt(epochSize, DEFAULT_PREFIX_EPOCH_SIZE)
  const charLimit = normalizePosInt(triggerChars, DEFAULT_PREFIX_TRIGGER_CHARS)

  // Check whether the previously observed prefix remained byte-for-byte identical
  // before we decide whether to freeze a new epoch.
  const prevLen = ledger.lastPrefixLength
  let externalPrefixMutated = false
  if (prevLen > 0 && ledger.prefixSha256) {
    if (loopMessages.length < prevLen) {
      externalPrefixMutated = true
    } else {
      const priorSliceSha = computeMessagesPrefixSha256(loopMessages, prevLen)
      if (priorSliceSha !== ledger.prefixSha256) {
        externalPrefixMutated = true
      }
    }
  }

  const frozenSet = new Set(ledger.frozenIndices)
  const toolMsgIndices = []
  for (let i = 0; i < loopMessages.length; i += 1) {
    const m = loopMessages[i]
    if (isCompactableToolMessage(m)) {
      toolMsgIndices.push(i)
      if (m._compacted) frozenSet.add(i)
    }
  }

  const cutoff = Math.max(0, toolMsgIndices.length - keepN)
  const earlyIndices = toolMsgIndices.slice(0, cutoff)
  const unfrozenEarlyIndices = earlyIndices.filter((idx) => !frozenSet.has(idx) && !loopMessages[idx]?._compacted)
  const unfrozenEarlyChars = unfrozenEarlyIndices.reduce(
    (sum, idx) => sum + String(loopMessages[idx]?.content || '').length,
    0
  )

  const shouldFreeze =
    unfrozenEarlyIndices.length > 0 &&
    (unfrozenEarlyIndices.length >= batchSize || unfrozenEarlyChars >= charLimit)

  let compactedCount = 0
  let compactedChars = 0
  const newlyFrozenIndices = []

  if (shouldFreeze) {
    const nextEpoch = ledger.epoch + 1
    for (const idx of unfrozenEarlyIndices) {
      const msg = loopMessages[idx]
      if (!msg || msg._compacted || frozenSet.has(idx)) continue
      const anchors = extractToolMessageAnchors(msg)
      msg.content = formatCompactedToolMessage(anchors, nextEpoch)
      msg._compacted = true
      msg._frozenEpoch = nextEpoch
      msg._compactedAnchors = anchors
      frozenSet.add(idx)
      newlyFrozenIndices.push(idx)
      compactedCount += 1
      compactedChars += anchors.origChars
    }

    if (compactedCount > 0) {
      ledger.epoch = nextEpoch
      ledger.frozenIndices = Array.from(frozenSet).sort((a, b) => a - b)
      ledger.compactionCount += 1
      ledger.totalCompactedMessages += compactedCount
      ledger.totalCompactedChars += compactedChars
      ledger.lastEpochAt = Date.now()

      const frozenUpToIndex = Math.max(...newlyFrozenIndices) + 1
      const frozenPrefixSha256 = computeMessagesPrefixSha256(loopMessages, frozenUpToIndex)
      ledger.frozenSnapshots.push({
        epoch: nextEpoch,
        frozenAt: ledger.lastEpochAt,
        upToIndex: frozenUpToIndex,
        messageIndices: newlyFrozenIndices,
        compactedCount,
        compactedChars,
        prefixSha256: frozenPrefixSha256
      })
    }
  } else {
    ledger.frozenIndices = Array.from(frozenSet).sort((a, b) => a - b)
  }

  const prefixSha256 = computeMessagesPrefixSha256(loopMessages, loopMessages.length)
  const prefixMutated = compactedCount > 0 || externalPrefixMutated
  const prefixPreserved = !prefixMutated

  ledger.prefixSha256 = prefixSha256
  ledger.lastPrefixLength = loopMessages.length
  ledger.totalToolTurns += 1
  if (prefixMutated) {
    ledger.mutatedTurns += 1
  } else {
    ledger.preservedTurns += 1
  }
  ledger.lastTurnPrefixMutated = prefixMutated
  ledger.lastTurnPrefixPreserved = prefixPreserved

  return {
    compacted: compactedCount > 0,
    compactedCount,
    compactedChars,
    epoch: ledger.epoch,
    prefixSha256,
    prefixPreserved,
    prefixMutated,
    frozenIndices: [...ledger.frozenIndices],
    ledgerState: ledger
  }
}

/**
 * Produce a concise, JSON-safe telemetry snapshot from a Prefix Ledger state.
 */
export function summarizePrefixLedgerTelemetry(ledgerState) {
  const s = ledgerState && typeof ledgerState === 'object' ? ledgerState : createPrefixLedgerState()
  const preservedTurns = Number(s.preservedTurns || 0)
  const mutatedTurns = Number(s.mutatedTurns || 0)
  const totalToolTurns = Number(s.totalToolTurns || preservedTurns + mutatedTurns)
  const prefixCacheHitsEstimate =
    totalToolTurns > 0 ? Number((preservedTurns / totalToolTurns).toFixed(4)) : 1

  return {
    prefixEpoch: Number(s.epoch || 0),
    epoch: Number(s.epoch || 0),
    prefixSha256: s.prefixSha256 || null,
    frozenCount: Array.isArray(s.frozenIndices) ? s.frozenIndices.length : 0,
    frozenSnapshotsCount: Array.isArray(s.frozenSnapshots) ? s.frozenSnapshots.length : 0,
    compactionCount: Number(s.compactionCount || 0),
    totalCompactedMessages: Number(s.totalCompactedMessages || 0),
    totalCompactedChars: Number(s.totalCompactedChars || 0),
    compactedChars: Number(s.totalCompactedChars || 0),
    preservedTurns,
    mutatedTurns,
    totalToolTurns,
    prefixMutated: Boolean(s.lastTurnPrefixMutated),
    prefixPreserved: s.lastTurnPrefixPreserved !== false,
    prefixCacheHitsEstimate
  }
}
