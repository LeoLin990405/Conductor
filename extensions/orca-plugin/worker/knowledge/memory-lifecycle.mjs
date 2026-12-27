/**
 * worker/knowledge/memory-lifecycle.mjs
 *
 * Zero-dependency async memory lifecycle engine (Node 20+ ESM):
 *   1. Bilingual CN/EN trigram Jaccard similarity (`computeTrigramJaccard`)
 *   2. 4-tier admission with taint/secret fail-closed checks & per-task cap
 *   3. Private 0o600 symlink-safe atomic JSONL queue with SHA-256 content dedup
 *   4. Dual-path consolidation (trigram fast path + optional LanceDB slow path + judge hook)
 *   5. Reversible half-life decay with hit reinforcement & exemptions (`authority: false`)
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { redactSecretTokens } from './event-lesson-distiller.mjs'
import { taintCheckMemoryProposal } from './security-guard.mjs'

export const MEMORY_QUEUE_FILENAME = 'memory-queue.jsonl'
export const DEFAULT_MAX_CANDIDATES_PER_TASK = 5
export const HALF_LIFE_DAYS = Object.freeze({ anchor: Infinity, fact: 180, judgment: 60, experience: 30, unconfirmed: 14 })

const DAY_MS = 86_400_000
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
const DROP_KINDS = new Set(['heartbeat', 'progress', 'log', 'noise', 'retry_ok'])
const WORKING_TTL_KINDS = new Set(['working', 'todo', 'scratch', 'plan_draft'])
const FACT_KINDS = new Set(['fact', 'rule', 'preference', 'decision'])
const VALID_VERDICTS = new Set(['skip', 'merge', 'supersede', 'add'])
const CJK_WS_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g
const SECRET_RESIDUAL_RE = /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[a-zA-Z0-9-]{10,})\b)/
const KV_PAIR_RE = /(?:^|[\s,;，；])([a-zA-Z][a-zA-Z0-9_-]{1,24}(?:\s+[a-zA-Z][a-zA-Z0-9_-]{1,20})?|[\u4e00-\u9fff]{2,8})\s*[:=：]\s*(?!\/\/)([a-zA-Z0-9._%+\u4e00-\u9fff-]{1,32})/g
const NUM_TOKEN_RE = /\b\d+(?:\.\d+)?(?:ms|s|m|h|d|gb|mb|kb|px|%|秒|分|天|次)?\b/gi

const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')
const round4 = (n) => Math.round(n * 10000) / 10000
const hasSecretSurvived = (t) => Boolean(t && (t.includes('[REDACTED_OVERSIZED]') || t.includes('[REDACTED_DEPTH]') || SECRET_RESIDUAL_RE.test(t)))
const readTaskCount = (counts, id) => (!id || !counts ? 0 : Number(counts instanceof Map ? counts.get(id) || 0 : counts[id] || 0))
const normalizeForSimilarity = (raw) =>
  raw === null || raw === undefined ? '' : String(raw).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(CJK_WS_RE, '$1')

function buildSortedTrigrams(norm) {
  if (!norm) return []
  if (norm.length < 3) return [norm]
  const set = new Set()
  for (let i = 0; i <= norm.length - 3; i += 1) set.add(norm.slice(i, i + 3))
  return Array.from(set).sort()
}

export function computeTrigramJaccard(a, b) {
  const ga = buildSortedTrigrams(normalizeForSimilarity(a))
  const gb = buildSortedTrigrams(normalizeForSimilarity(b))
  if (!ga.length || !gb.length) return 0
  let i = 0, j = 0, inter = 0
  while (i < ga.length && j < gb.length) {
    if (ga[i] === gb[j]) { inter += 1; i += 1; j += 1 } else if (ga[i] < gb[j]) i += 1; else j += 1
  }
  const union = ga.length + gb.length - inter
  return union === 0 ? 0 : round4(inter / union)
}

export function classifyTaskMemoryAdmission(item = {}, { taskCounts, maxCandidates = DEFAULT_MAX_CANDIDATES_PER_TASK } = {}) {
  const rawTitle = String(item?.title ?? '')
  const rawText = String(item?.text ?? item?.body ?? item?.content ?? '')
  const rawCue = String(item?.cue ?? '')
  const rawEvidence = String(item?.evidence ?? '')
  const kind = String(item?.kind ?? item?.type ?? 'experience').trim().toLowerCase()
  const epistemic = String(item?.epistemic ?? '').trim().toLowerCase()
  const anchor = item?.anchor === true
  const taskId = String(item?.taskId ?? item?.task_id ?? '').trim()

  const title = redactSecretTokens(rawTitle).trim()
  const text = redactSecretTokens(rawText).trim()
  const cue = redactSecretTokens(rawCue).trim()
  const evidence = redactSecretTokens(rawEvidence).trim()

  const sanitized = {
    id: String(item?.id || `mq_${sha256Hex(`${kind}|${rawText}`).slice(0, 12)}`),
    taskId, title, text, kind, epistemic, anchor,
    source: String(item?.source || ''),
    provenance: String(item?.provenance || ''),
    evidenceRef: String(item?.evidenceRef ?? item?.evidence_ref ?? ''),
    domain: String(item?.domain || 'memory'),
    tags: Array.isArray(item?.tags) ? item.tags.map(String) : [],
    hits: Math.max(0, Number(item?.hits) || 0),
    hasActiveRef: item?.hasActiveRef === true,
    disputed: item?.disputed === true,
    createdAt: item?.createdAt ?? item?.created_at ?? null,
    authority: false
  }

  const taint = taintCheckMemoryProposal({
    title: rawTitle, body: rawText, cue: rawCue, evidence: rawEvidence,
    source: item?.source, provenance: item?.provenance
  })
  if (taint.tainted) {
    return { admit: false, tier: 'drop', withheld: true, reason: 'tainted_memory_proposal', findings: taint.findings, sanitized }
  }
  if (hasSecretSurvived(title) || hasSecretSurvived(text) || hasSecretSurvived(cue) || hasSecretSurvived(evidence)) {
    return { admit: false, tier: 'drop', withheld: true, reason: 'secret_redaction_incomplete', findings: [], sanitized }
  }
  if (DROP_KINDS.has(kind)) {
    return { admit: false, tier: 'drop', withheld: false, reason: `transient_kind:${kind}`, sanitized }
  }
  if (normalizeForSimilarity(text).length < 8) {
    return { admit: false, tier: 'drop', withheld: false, reason: 'text_too_short', sanitized }
  }
  if (WORKING_TTL_KINDS.has(kind)) {
    return { admit: false, tier: 'working_ttl', ttlDays: 7, withheld: false, reason: 'working_ttl', sanitized }
  }
  if (FACT_KINDS.has(kind) || epistemic === 'fact' || anchor) {
    return { admit: true, tier: 'fact', withheld: false, reason: 'admitted_fact', sanitized }
  }
  if (taskId && readTaskCount(taskCounts, taskId) >= maxCandidates) {
    return { admit: false, tier: 'experience', withheld: false, reason: 'task_cap_exceeded', sanitized }
  }
  return { admit: true, tier: 'experience', withheld: false, reason: 'admitted_experience', sanitized }
}

// ---------------------------------------------------------------------------
// Private 0o600 symlink-safe JSONL queue
// ---------------------------------------------------------------------------

export const getMemoryQueuePath = (baseDir) =>
  path.join(baseDir ? String(baseDir) : path.join(os.homedir(), '.conductor'), MEMORY_QUEUE_FILENAME)

function makeSymlinkError(targetPath) {
  const err = new Error(`Refusing symlink path for memory queue: ${targetPath}`)
  err.code = 'SYMLINK_FORBIDDEN'
  return err
}

function assertNoSymlink(filePath) {
  for (const [p, mustBeFile] of [[path.dirname(filePath), false], [filePath, true]]) {
    try {
      const st = fs.lstatSync(p)
      if (st.isSymbolicLink() || (mustBeFile && !st.isFile())) throw makeSymlinkError(p)
    } catch (err) {
      if (err.code === 'SYMLINK_FORBIDDEN' || err.code !== 'ENOENT') throw err
    }
  }
}

export function loadMemoryQueue(baseDir) {
  const filePath = getMemoryQueuePath(baseDir)
  assertNoSymlink(filePath)
  let fd, raw = ''
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW)
    raw = fs.readFileSync(fd, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return []
    if (err.code === 'ELOOP') throw makeSymlinkError(filePath)
    throw err
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
  const items = []
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const parsed = JSON.parse(t)
      if (parsed && typeof parsed === 'object') items.push(parsed)
    } catch { /* skip malformed line */ }
  }
  return items
}

export function writeMemoryQueue(baseDir, items = []) {
  const filePath = getMemoryQueuePath(baseDir)
  assertNoSymlink(filePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  assertNoSymlink(filePath)
  const list = Array.isArray(items) ? items : []
  const content = list.length ? `${list.map((it) => JSON.stringify(it)).join('\n')}\n` : ''
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600)
    fs.writeFileSync(fd, content, 'utf8')
    fs.fchmodSync(fd, 0o600)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmpPath, filePath)
    fs.chmodSync(filePath, 0o600)
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }
  return { path: filePath, count: list.length }
}

export function enqueueMemoryCandidate(baseDir, item, opts = {}) {
  const filePath = getMemoryQueuePath(baseDir)
  let existing
  try {
    existing = loadMemoryQueue(baseDir)
  } catch (err) {
    return {
      ok: false, queued: false, duplicate: false,
      errorCode: err.code === 'SYMLINK_FORBIDDEN' ? 'SYMLINK_FORBIDDEN' : 'QUEUE_READ_ERROR',
      error: err.message, path: filePath
    }
  }
  const taskCounts = opts.taskCounts || new Map()
  if (!opts.taskCounts) {
    for (const e of existing) {
      if (e.taskId && e.tier === 'experience') taskCounts.set(e.taskId, (taskCounts.get(e.taskId) || 0) + 1)
    }
  }
  const admission = classifyTaskMemoryAdmission(item, { taskCounts, maxCandidates: opts.maxCandidates })
  if (!admission.admit) return { ok: true, queued: false, duplicate: false, admission, path: filePath }

  const contentHash = sha256Hex(normalizeForSimilarity(admission.sanitized.text))
  if (existing.some((x) => x.contentHash === contentHash)) {
    return { ok: true, queued: false, duplicate: true, contentHash, admission, path: filePath }
  }
  const nowMs = opts.nowMs ?? Date.now()
  const entry = {
    ...admission.sanitized,
    id: item?.id ? String(item.id) : `mq_${crypto.randomBytes(6).toString('hex')}`,
    tier: admission.tier, contentHash, authority: false,
    enqueuedAt: new Date(nowMs).toISOString(),
    createdAt: admission.sanitized.createdAt ?? nowMs
  }
  try {
    writeMemoryQueue(baseDir, [...existing, entry])
  } catch (err) {
    return {
      ok: false, queued: false, duplicate: false,
      errorCode: err.code === 'SYMLINK_FORBIDDEN' ? 'SYMLINK_FORBIDDEN' : 'QUEUE_WRITE_ERROR',
      error: err.message, path: filePath
    }
  }
  return { ok: true, queued: true, duplicate: false, id: entry.id, contentHash, entry, admission, path: filePath }
}

// ---------------------------------------------------------------------------
// Dual-path consolidation (trigram fast path + LanceDB slow path)
// ---------------------------------------------------------------------------

function extractKvPairs(text) {
  const map = new Map()
  KV_PAIR_RE.lastIndex = 0
  let m
  const lower = String(text || '').toLowerCase()
  while ((m = KV_PAIR_RE.exec(lower)) !== null) {
    const key = m[1].replace(/\s+/g, ' ').trim()
    if (key && key !== 'http' && key !== 'https') map.set(key, m[2].trim())
  }
  return map
}

function detectAttributeConflict(candText, matchText) {
  const candKv = extractKvPairs(candText)
  const matchKv = extractKvPairs(matchText)
  for (const [k, candVal] of candKv.entries()) {
    if (matchKv.has(k) && matchKv.get(k) !== candVal) return { conflict: true, key: k, from: matchKv.get(k), to: candVal }
  }
  if (computeTrigramJaccard(candText, matchText) >= 0.45) {
    const a = (String(candText || '').toLowerCase().match(NUM_TOKEN_RE) || []).join('|')
    const b = (String(matchText || '').toLowerCase().match(NUM_TOKEN_RE) || []).join('|')
    if (a && b && a !== b) return { conflict: true, key: 'numeric_value', from: b, to: a }
  }
  return { conflict: false }
}

function buildLink(verdict, candidate, bestMatch, bestScore, conflict) {
  if (verdict === 'merge' && bestMatch?.id) {
    return {
      link_id: `lnk_${sha256Hex(`merged_from|${candidate.id}|${bestMatch.id}`).slice(0, 12)}`,
      from_id: candidate.id, to_id: bestMatch.id, relation: 'merged_from', weight: bestScore, note: `score=${bestScore}`
    }
  }
  if (verdict === 'supersede' && bestMatch?.id) {
    return {
      link_id: `lnk_${sha256Hex(`supersedes|${candidate.id}|${bestMatch.id}`).slice(0, 12)}`,
      from_id: candidate.id, to_id: bestMatch.id, relation: 'supersedes', weight: 1,
      note: conflict.conflict ? `${conflict.key}: ${conflict.from} -> ${conflict.to}` : 'superseded'
    }
  }
  if (verdict === 'add' && candidate.evidenceRef) {
    return {
      link_id: `lnk_${sha256Hex(`evidence_for|${candidate.evidenceRef}|${candidate.id}`).slice(0, 12)}`,
      from_id: candidate.evidenceRef, to_id: candidate.id, relation: 'evidence_for', weight: 1, note: `evidence=${candidate.evidenceRef}`
    }
  }
  return null
}

export async function consolidateMemoryBatch({
  baseDir, existingMemories = [], lanceDbClient = null, judgeFn = null,
  dryRun = true, maxBatch = 20, mergeThreshold = 0.72, skipThreshold = 0.9, nowMs = Date.now()
} = {}) {
  const counts = { skip: 0, merge: 0, supersede: 0, add: 0, withheld: 0, failed: 0 }
  let queue
  try {
    queue = loadMemoryQueue(baseDir)
  } catch (err) {
    return { ok: false, dryRun: Boolean(dryRun), errorCode: err.code || 'QUEUE_READ_ERROR', error: err.message, processed: 0, remaining: 0, counts, decisions: [], links: [], semanticUsed: false }
  }

  const limit = Number.isFinite(Number(maxBatch)) && Number(maxBatch) > 0 ? Math.floor(Number(maxBatch)) : 20
  const batch = queue.slice(0, limit)
  const remaining = queue.slice(batch.length)
  const decisions = [], links = [], retryQueue = []
  let semanticUsed = false
  const existingById = new Map(existingMemories.filter((m) => m?.id).map((m) => [String(m.id), m]))

  for (const candidate of batch) {
    const taint = taintCheckMemoryProposal({ title: candidate?.title, body: candidate?.text, source: candidate?.source, provenance: candidate?.provenance })
    if (taint.tainted || hasSecretSurvived(candidate?.text)) {
      counts.withheld += 1
      decisions.push({
        id: candidate.id, contentHash: candidate.contentHash, action: 'withheld', targetId: null,
        scores: { trigram: 0, semantic: 0, best: 0 }, authority: false,
        reason: taint.tainted ? 'tainted_memory_proposal' : 'secret_redaction_incomplete'
      })
      continue
    }

    let bestFast = null
    for (const mem of existingMemories) {
      const memText = String(mem?.text ?? mem?.body ?? mem?.content ?? '')
      const score = computeTrigramJaccard(candidate.text, memText)
      if (!bestFast || score > bestFast.score) bestFast = { id: String(mem?.id || ''), text: memText, score, source: 'trigram' }
    }

    let bestSemantic = null
    if (lanceDbClient && typeof lanceDbClient.search === 'function') {
      try {
        const res = await lanceDbClient.search({ query: candidate.text, domain: 'memory', modality: 'memory', limit: 5 })
        const hits = res?.data?.results || res?.data?.hits || res?.results
        if (res?.ok && Array.isArray(hits)) {
          semanticUsed = true
          for (const hit of hits) {
            const id = String(hit?.source_id || hit?.chunk_id || hit?.id || '')
            const matched = existingById.get(id)
            const rawScore = typeof hit?.score === 'number' ? hit.score : typeof hit?.distance === 'number' ? Math.max(0, 1 - hit.distance) : 0
            const norm = { id: id || String(matched?.id || ''), text: String(matched?.text ?? matched?.body ?? hit?.text ?? ''), score: round4(rawScore), source: 'lancedb' }
            if (!bestSemantic || norm.score > bestSemantic.score) bestSemantic = norm
          }
        }
      } catch { /* fail-open to trigram fast path */ }
    }

    const trigramScore = bestFast?.score ?? 0
    const semanticScore = bestSemantic?.score ?? 0
    const bestMatch = semanticScore > trigramScore ? bestSemantic : bestFast
    const bestScore = bestMatch?.score ?? 0
    const conflict = bestMatch ? detectAttributeConflict(candidate.text, bestMatch.text) : { conflict: false }

    let verdict = 'add', reason = 'novel_candidate'
    if (bestMatch && conflict.conflict) { verdict = 'supersede'; reason = `attribute_conflict:${conflict.key}` }
    else if (bestMatch && bestScore >= skipThreshold && !candidate.evidenceRef) { verdict = 'skip'; reason = 'duplicate_no_new_evidence' }
    else if (bestMatch && bestScore >= mergeThreshold) { verdict = 'merge'; reason = 'similar_candidate_merge' }

    if (typeof judgeFn === 'function') {
      try {
        const judged = await judgeFn({ candidate, match: bestMatch, scores: { trigram: trigramScore, semantic: semanticScore, best: bestScore } })
        const norm = String(typeof judged === 'string' ? judged : judged?.verdict ?? judged?.action ?? '').trim().toLowerCase()
        if (VALID_VERDICTS.has(norm)) {
          verdict = norm
          if (typeof judged === 'object' && judged?.reason) reason = String(judged.reason)
        }
      } catch { /* fail-open to deterministic verdict */ }
    }

    const link = buildLink(verdict, candidate, bestMatch, bestScore, conflict)
    if (link) links.push(link)
    counts[verdict] += 1
    decisions.push({
      id: candidate.id, contentHash: candidate.contentHash, action: verdict, targetId: bestMatch?.id || null,
      scores: { trigram: trigramScore, semantic: semanticScore, best: bestScore },
      conflict: conflict.conflict ? conflict : null, authority: false, reason,
      tier: candidate.tier, text: candidate.text, consolidatedAt: new Date(nowMs).toISOString()
    })
  }

  if (!dryRun) {
    try {
      writeMemoryQueue(baseDir, [...retryQueue, ...remaining])
    } catch (err) {
      return { ok: false, dryRun: false, errorCode: err.code || 'QUEUE_WRITE_ERROR', error: err.message, processed: batch.length, remaining: queue.length, counts, decisions, links, semanticUsed }
    }
  }
  return { ok: true, dryRun: Boolean(dryRun), processed: batch.length, remaining: remaining.length + retryQueue.length, counts, decisions, links, semanticUsed }
}

// ---------------------------------------------------------------------------
// Reversible half-life decay & exemptions
// ---------------------------------------------------------------------------

function resolveTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function scoreMemoryStrength(mem = {}, { nowMs = Date.now(), defaultIdleDays = 30 } = {}) {
  const exemptReason = mem?.anchor === true ? 'anchor' : mem?.hasActiveRef === true ? 'active_ref' : mem?.disputed === true ? 'disputed' : null
  const tierKey = String(mem?.tier ?? mem?.epistemic ?? mem?.kind ?? 'experience').trim().toLowerCase()
  const halfLifeDays = mem?.anchor === true ? HALF_LIFE_DAYS.anchor : (HALF_LIFE_DAYS[tierKey] ?? HALF_LIFE_DAYS.experience)
  const refTs = resolveTimestampMs(mem?.lastHitAt ?? mem?.last_hit_at) ?? resolveTimestampMs(mem?.updatedAt ?? mem?.updated_at) ?? resolveTimestampMs(mem?.createdAt ?? mem?.created_at)
  const ageDays = refTs !== null ? Math.max(0, (nowMs - refTs) / DAY_MS) : Math.max(0, Number(defaultIdleDays) || 30)
  const base = typeof mem?.baseStrength === 'number' && Number.isFinite(mem.baseStrength) ? Math.max(0, mem.baseStrength) : 1
  const hits = Math.max(0, Number(mem?.hits) || 0)
  const decayFactor = Number.isFinite(halfLifeDays) && halfLifeDays > 0 ? Math.pow(2, -ageDays / halfLifeDays) : 1
  return {
    strength: Math.max(0, round4(base * decayFactor * (1 + 0.18 * Math.log1p(hits)))),
    ageDays: Math.round(ageDays * 100) / 100,
    halfLifeDays,
    exempt: exemptReason !== null,
    exemptReason
  }
}

export function evaluateMemoryDecay(
  memories = [],
  { nowMs = Date.now(), demoteThreshold = 0.45, archiveThreshold = 0.2, defaultIdleDays = 30 } = {}
) {
  const keep = [], demote = [], archive = [], exempt = []
  const validToIso = new Date(nowMs).toISOString()
  for (const mem of Array.isArray(memories) ? memories : []) {
    const score = scoreMemoryStrength(mem, { nowMs, defaultIdleDays })
    if (score.exempt) exempt.push({ ...mem, action: 'exempt', ...score })
    else if (score.strength < archiveThreshold) archive.push({ ...mem, action: 'archive', suggestedValidTo: validToIso, ...score })
    else if (score.strength < demoteThreshold) demote.push({ ...mem, action: 'demote', ...score })
    else keep.push({ ...mem, action: 'keep', ...score })
  }
  return { keep, demote, archive, exempt, counts: { keep: keep.length, demote: demote.length, archive: archive.length, exempt: exempt.length } }
}
