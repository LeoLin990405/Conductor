/**
 * memory-proposal-store.mjs — Atomic `0600` stage/drain ledger persistence, proposal normalization,
 * commit execution (`memfw` | `skill` | `harness`), and undo execution helpers.
 *
 * Extracted from `memory-proposal.mjs` under SPEC-v140 (Layer 1 knowledge domain).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_HARNESS_PROFILES_DIR,
  loadHarnessProfile,
  rollbackHarnessProfile,
  saveHarnessProfile
} from './harness-profile.mjs'
import { deleteMemfwMemory } from './memfw-cli-adapter.mjs'
import {
  CANONICAL_MEMFW_PRIVACY_SET,
  formatCanonicalMemfwBody,
  inferMemfwEpistemic,
  normalizeMemfwCliType,
  normalizeMemfwPrivacy
} from './memfw-format.mjs'
import {
  isUntrustedProvenance,
  sanitizeFindingsForAudit,
  sanitizeSecurityAuditEvent,
  taintCheckMemoryProposal
} from './security-guard.mjs'
import { DEFAULT_SKILL_HUB_DIR, learnLocalSkill } from './skill-hub.mjs'

export { deleteMemfwMemory }

export const PROPOSAL_ALLOWED_TYPES = new Set(['decision', 'pitfall', 'preference', 'fact', 'open-question'])
export const PROPOSAL_ALLOWED_PRIVACY = CANONICAL_MEMFW_PRIVACY_SET
export const PROPOSAL_ALLOWED_DESTINATIONS = new Set(['memfw', 'skill', 'harness'])
export const STAGED_PROPOSALS_FILENAME = 'memfw-proposals.jsonl'
export const MAX_PROPOSAL_ITEMS = 6

const TAINT_SEVERITY_ORDER = Object.freeze({ none: 0, medium: 1, high: 2, critical: 3 })
const SAFE_STAGED_ITEM_ID_RE = /^mpi_[a-zA-Z0-9_-]{4,32}$/

export function maxTaintSeverity(...severities) {
  let best = 'none'
  let bestRank = 0
  for (const raw of severities) {
    const norm = String(raw || '').trim().toLowerCase()
    const rank = TAINT_SEVERITY_ORDER[norm] ?? 0
    if (rank > bestRank) {
      best = norm
      bestRank = rank
    }
  }
  return best
}

function normalizeDestination(rawDest) {
  const clean = String(rawDest || '').trim().toLowerCase()
  return PROPOSAL_ALLOWED_DESTINATIONS.has(clean) ? clean : 'memfw'
}

export function slugifySkillName(raw, fallback = 'learned-rule') {
  const ascii = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (ascii.length >= 3) return ascii
  const hash = crypto.createHash('sha1').update(String(raw || fallback)).digest('hex').slice(0, 8)
  return `${fallback}-${hash}`
}

function normalizeType(rawType) {
  const clean = String(rawType || '').trim().toLowerCase()
  if (PROPOSAL_ALLOWED_TYPES.has(clean)) return clean
  if (clean === 'lesson' || clean === 'bug' || clean === 'gotcha') return 'pitfall'
  if (clean === 'pref' || clean === 'style' || clean === 'rule') return 'preference'
  if (clean === 'question' || clean === 'unknown') return 'open-question'
  return 'decision'
}

function normalizePrivacy(rawPrivacy) {
  return normalizeMemfwPrivacy(rawPrivacy)
}

function mapTypeForMemfwCli(type) {
  return normalizeMemfwCliType(type)
}

function cleanText(raw, maxLen) {
  return String(raw || '').trim().slice(0, maxLen)
}

function makeProposalKey(title, body) {
  return `${String(title || '').toLowerCase().replace(/\s+/g, ' ').trim()}::${String(body || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)}`
}

/**
 * Normalize raw candidate items from Brain JSON, `sa-mem propose`, or UI click.
 */
export function normalizeRawMemoryProposals(
  rawItems = [],
  { defaultSource = 'agent_propose', preserveTrustedIds = false } = {}
) {
  const list = Array.isArray(rawItems) ? rawItems : []
  const out = []
  const seen = new Set()
  const usedIds = new Set()
  const allocateServerId = () => {
    let candidate = `mpi_${crypto.randomBytes(4).toString('hex')}`
    while (usedIds.has(candidate)) {
      candidate = `mpi_${crypto.randomBytes(4).toString('hex')}`
    }
    usedIds.add(candidate)
    return candidate
  }
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const title = cleanText(String(item.title || '').replace(/\s+/g, ' '), 120)
    const body = cleanText(item.body || item.content || '', 6000)
    if (title.length < 2 || body.length < 6) continue
    const key = makeProposalKey(title, body)
    if (seen.has(key)) continue
    seen.add(key)
    const cue = cleanText(item.cue || '', 260)
    const evidence = cleanText(item.evidence || '', 500)
    const source = String(item.source || defaultSource).trim().slice(0, 32)
    const provenance = cleanText(item.provenance || '', 64)
    const taint = taintCheckMemoryProposal({ title, body, cue, evidence, source, provenance })
    let resolvedId = null
    if (preserveTrustedIds && typeof item.id === 'string') {
      const trimmedId = item.id.trim()
      if (SAFE_STAGED_ITEM_ID_RE.test(trimmedId) && !usedIds.has(trimmedId)) {
        usedIds.add(trimmedId)
        resolvedId = trimmedId
      }
    }
    if (!resolvedId) {
      resolvedId = allocateServerId()
    }
    out.push({
      id: resolvedId,
      destination: normalizeDestination(item.destination),
      title,
      body,
      type: normalizeType(item.type),
      privacy: normalizePrivacy(item.privacy),
      cue,
      evidence,
      skillName: item.skillName ? slugifySkillName(item.skillName) : '',
      domain: cleanText(item.domain || '', 64),
      reason: cleanText(item.reason || '', 220),
      source,
      ...(provenance ? { provenance } : {}),
      tainted: taint.tainted,
      taintSeverity: taint.severity,
      taintReasons: taint.reasons,
      taintFindings: sanitizeFindingsForAudit(taint.findings),
      requiresUserConfirm: taint.tainted
    })
    if (out.length >= MAX_PROPOSAL_ITEMS) break
  }
  return out
}

/**
 * Append a staged proposal record into `$SA_SCRATCH_DIR/memfw-proposals.jsonl`
 * (called by `bin/sa-mem propose` after dry-run validation).
 */
export function appendStagedMemoryProposal({ scratchDir, title, body, type = 'decision', privacy = '', reason = '' } = {}) {
  if (!scratchDir) return { ok: false, error: 'missing scratchDir' }
  const normalized = normalizeRawMemoryProposals([{ title, body, type, privacy, reason, source: 'agent_propose' }], {
    defaultSource: 'agent_propose'
  })
  if (normalized.length === 0) return { ok: false, error: 'invalid memory proposal payload' }
  const record = { ...normalized[0], stagedAt: Date.now() }
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
    const filePath = path.join(scratchDir, STAGED_PROPOSALS_FILENAME)
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { ok: true, filePath, item: record }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

/**
 * Drain and clear all staged proposals from `$SA_SCRATCH_DIR/memfw-proposals.jsonl`.
 */
export function drainStagedMemoryProposals(scratchDir) {
  if (!scratchDir) return []
  const filePath = path.join(scratchDir, STAGED_PROPOSALS_FILENAME)
  try {
    if (!fs.existsSync(filePath)) return []
    const raw = fs.readFileSync(filePath, 'utf8')
    try {
      fs.unlinkSync(filePath)
    } catch {
      // ignore cleanup error
    }
    const items = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') items.push(parsed)
      } catch {
        // ignore malformed line
      }
    }
    return normalizeRawMemoryProposals(items, { defaultSource: 'agent_propose' })
  } catch {
    return []
  }
}

/**
 * Commit user-selected & edited proposal items into their chosen destination (`memfw` | `skill` | `harness`).
 * Only called after explicit human confirmation in chat.
 */
export async function commitMemoryProposal({
  proposal,
  submittedItems = null,
  vaultRoot = '',
  bridge = null,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  profilesDir = DEFAULT_HARNESS_PROFILES_DIR,
  defaultDomain = '',
  skillMemfwBin = undefined,
  autoCommit = false,
  allowTaintedConfirm = false
} = {}) {
  if (!proposal || !Array.isArray(proposal.items)) {
    return { ok: false, error: '无效的记忆确认提案' }
  }

  const baseById = new Map(proposal.items.map((it) => [it.id, it]))
  const incoming = Array.isArray(submittedItems) && submittedItems.length > 0 ? submittedItems : proposal.items
  const toCommit = []
  let skippedCommittedCount = 0
  for (const raw of incoming) {
    if (!raw || raw.selected === false) continue
    const hasTrustedBase = Boolean(raw.id && baseById.has(raw.id))
    const base = hasTrustedBase ? baseById.get(raw.id) : null
    // P1-5: Never duplicate writes for items already committed in an earlier partial batch
    if (hasTrustedBase && base?.committed === true) {
      skippedCommittedCount += 1
      continue
    }
    const destination = normalizeDestination(raw.destination ?? base?.destination ?? 'memfw')
    const title = cleanText(String(raw.title ?? base?.title ?? '').replace(/\s+/g, ' '), 120)
    const body = cleanText(raw.body ?? base?.body ?? '', 6000)
    const type = normalizeType(raw.type ?? base?.type ?? 'decision')
    const privacy = normalizePrivacy(raw.privacy ?? base?.privacy ?? '')
    const action = raw.action === 'supersede' ? 'supersede' : 'add'
    const targetMemoryId = String(raw.targetMemoryId ?? raw.suggestedTargetId ?? base?.suggestedTargetId ?? '').trim()
    const cue = cleanText(raw.cue ?? base?.cue ?? title, 260)
    const evidence = cleanText(raw.evidence ?? base?.evidence ?? '', 500)
    const skillName = slugifySkillName(raw.skillName || base?.skillName || title)
    const domain = cleanText(raw.domain ?? base?.domain ?? defaultDomain ?? '', 64)

    // P2-1: Preserve trusted staged provenance (never allow client-submitted metadata to
    // downgrade untrusted/web/external provenance to local). Unknown IDs are explicitly untrusted.
    const rawSource = String(raw.source || '').trim().slice(0, 32)
    const rawProvenance = cleanText(raw.provenance || '', 64)
    let source = 'unknown_staged_id'
    let provenance = 'unknown_staged_id'
    if (hasTrustedBase && base) {
      const baseSource = String(base.source || proposal.source || '').trim().slice(0, 32)
      const baseProvenance = cleanText(base.provenance || '', 64)
      const baseUntrusted = isUntrustedProvenance(baseSource, baseProvenance)
      const rawUntrusted = isUntrustedProvenance(rawSource, rawProvenance)
      if (baseUntrusted) {
        source = baseSource
        provenance = baseProvenance
      } else if (rawUntrusted) {
        source = rawSource || baseSource
        provenance = rawProvenance || baseProvenance
      } else {
        source = baseSource
        provenance = baseProvenance
      }
    }

    // P1-1 & P2-1: Derive staged findings/reasons EXCLUSIVELY from trusted staged `base`
    // (never incorporate client-submitted `raw.taintFindings` or `raw.taintReasons` into audit telemetry).
    const stagedTainted = Boolean(hasTrustedBase && base?.tainted)
    const submittedTainted = Boolean(raw.tainted)
    const stagedTaintFindings =
      hasTrustedBase && Array.isArray(base?.taintFindings) ? sanitizeFindingsForAudit(base.taintFindings) : []
    const stagedTaintReasons = hasTrustedBase && Array.isArray(base?.taintReasons) ? base.taintReasons : []
    const stagedTaintSeverity = hasTrustedBase
      ? maxTaintSeverity(base?.taintSeverity || 'none', ...stagedTaintFindings.map((f) => f.severity))
      : 'none'
    const submittedTaintSeverity = submittedTainted ? maxTaintSeverity(raw.taintSeverity || 'none') : 'none'

    const itemId = hasTrustedBase && base?.id ? String(base.id) : `mpi_untrusted_${toCommit.length + 1}`
    toCommit.push({
      itemId,
      hasTrustedBase,
      destination,
      title,
      body,
      type,
      privacy,
      action,
      targetMemoryId,
      cue,
      evidence,
      skillName,
      domain,
      source,
      provenance,
      stagedTainted,
      submittedTainted,
      stagedTaintSeverity,
      submittedTaintSeverity,
      stagedTaintReasons,
      stagedTaintFindings
    })
  }

  if (toCommit.length === 0) {
    if (skippedCommittedCount > 0) {
      return {
        ok: true,
        alreadyCommitted: true,
        writtenCount: 0,
        supersededCount: 0,
        failedCount: 0,
        skippedCommittedCount,
        blockedTaintedIds: [],
        requiresSecondConfirm: false,
        partialCommit: false,
        results: [],
        securityAuditEvents: []
      }
    }
    return { ok: false, error: '请至少勾选 1 条要确认写入的条目' }
  }

  const results = []
  const securityAuditEvents = []
  const blockedTaintedIds = []
  let writtenCount = 0
  let supersededCount = 0
  let failedCount = 0

  for (const item of toCommit) {
    if (item.title.length < 2 || item.body.length < 6) {
      failedCount += 1
      results.push({
        itemId: item.itemId,
        destination: item.destination,
        ok: false,
        action: item.action,
        title: item.title,
        error: '标题或正文过短'
      })
      continue
    }

    const taint = taintCheckMemoryProposal({
      title: item.title,
      body: item.body,
      cue: item.cue,
      evidence: item.evidence,
      source: item.source,
      provenance: item.provenance
    })
    const isTainted = Boolean(taint.tainted || item.stagedTainted || item.submittedTainted)
    // P1-1: Audit findings come EXCLUSIVELY from trusted staged findings + fresh server-side scan
    const taintFindings = sanitizeFindingsForAudit([
      ...(Array.isArray(item.stagedTaintFindings) ? item.stagedTaintFindings : []),
      ...(Array.isArray(taint.findings) ? taint.findings : [])
    ])
    // P2-1: Strictly monotonic maximum taint severity across staged, valid submitted, fresh scan, and findings
    const rawMaxSeverity = maxTaintSeverity(
      item.stagedTaintSeverity,
      item.submittedTaintSeverity,
      taint.severity,
      ...taintFindings.map((f) => f.severity)
    )
    const finalTaintSeverity = isTainted ? (rawMaxSeverity === 'none' ? 'high' : rawMaxSeverity) : 'none'
    const reasons = isTainted
      ? taint.reasons.length > 0
        ? Array.from(new Set([...taint.reasons, ...item.stagedTaintReasons]))
        : item.stagedTaintReasons.length > 0
          ? item.stagedTaintReasons
          : ['tainted_memory_proposal']
      : []

    // P1-3: Emit `security.memory_tainted` AFTER enforcement/write decision with unambiguous outcome fields
    const emitTaintedOutcomeAudit = ({ wasBlocked, wasCommitted }) => {
      if (!isTainted) return null
      const attemptedAutoCommit = Boolean(autoCommit)
      const blocked = Boolean(wasBlocked)
      const committed = Boolean(wasCommitted)
      const autoCommitted = Boolean(attemptedAutoCommit && committed && !blocked)
      const bypassed = Boolean(attemptedAutoCommit && committed && !blocked)
      const auditEvent = sanitizeSecurityAuditEvent({
        type: 'security.memory_tainted',
        timestamp: new Date().toISOString(),
        phase: 'commit',
        proposalId: proposal.id || '',
        itemId: item.hasTrustedBase ? item.itemId : '',
        destination: item.destination,
        source: item.source || '',
        verdict: blocked ? 'BLOCK' : 'TAINTED',
        taintSeverity: finalTaintSeverity,
        maxSeverity: finalTaintSeverity,
        findings: taintFindings,
        attemptedAutoCommit,
        blocked,
        autoCommitted,
        bypassed,
        committed
      })
      if (auditEvent) securityAuditEvents.push(auditEvent)
      return auditEvent
    }

    if (isTainted) {
      const refused = Boolean(autoCommit || allowTaintedConfirm !== true)
      if (refused) {
        const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: true, wasCommitted: false })
        failedCount += 1
        blockedTaintedIds.push(item.itemId)
        results.push({
          itemId: item.itemId,
          destination: item.destination,
          ok: false,
          blocked: true,
          tainted: true,
          taintSeverity: finalTaintSeverity,
          taintReasons: reasons,
          requiresUserConfirm: true,
          action: item.action,
          title: item.title,
          error: autoCommit
            ? `已拒绝自动写入疑似污染的记忆提案 (${finalTaintSeverity}): ${reasons.join('; ')}`
            : `疑似污染的记忆提案需用户显式二次确认 (allowTaintedConfirm=true, ${finalTaintSeverity}): ${reasons.join('; ')}`,
          errorCode: 'SECURITY_MEMORY_TAINTED',
          auditEvent
        })
        continue
      }
    }

    // Destination 1: Skill Hub (evidence-backed cue + lesson + evidence)
    if (item.destination === 'skill') {
      const skillRes = await learnLocalSkill({
        name: item.skillName,
        description: item.title,
        cue: item.cue || item.title,
        lesson: item.body,
        evidence: item.evidence,
        requireEvidence: true,
        source: 'in-chat-confirm',
        hubDir,
        ...(skillMemfwBin !== undefined ? { memfwBin: skillMemfwBin } : {})
      }).catch((err) => ({ ok: false, error: String(err?.message || err) }))

      if (skillRes?.ok) {
        writtenCount += 1
        const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: true })
        results.push({
          itemId: item.itemId,
          destination: 'skill',
          ok: true,
          action: skillRes.action || 'learned',
          id: skillRes.skillId || `local/${item.skillName}`,
          title: item.title,
          type: item.type,
          savedAt: Date.now(),
          undoneAt: null,
          ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
          ...(auditEvent ? { auditEvent } : {})
        })
      } else {
        failedCount += 1
        const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: false })
        results.push({
          itemId: item.itemId,
          destination: 'skill',
          ok: false,
          action: 'learned',
          title: item.title,
          error: skillRes?.error || '沉淀到 Skill Hub 失败（需填写实证 Evidence）',
          ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
          ...(auditEvent ? { auditEvent } : {})
        })
      }
      continue
    }

    // Destination 2: Per-Domain Harness Profile (omitted-is-inherited + rollbackable)
    if (item.destination === 'harness') {
      const targetDomain = item.domain || defaultDomain
      if (!targetDomain) {
        failedCount += 1
        const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: false })
        results.push({
          itemId: item.itemId,
          destination: 'harness',
          ok: false,
          action: 'harness_save',
          title: item.title,
          error: '缺少目标项目域名，无法写入领域 Harness Profile',
          ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
          ...(auditEvent ? { auditEvent } : {})
        })
        continue
      }
      const prev = loadHarnessProfile({ domain: targetDomain, profilesDir })
      const lineToAdd = `- [${item.title}] ${item.body}`
      const prevAddendum = String(prev?.systemPromptAddendum || '').trim()
      const nextAddendum = prevAddendum.includes(lineToAdd)
        ? prevAddendum
        : [prevAddendum, lineToAdd].filter(Boolean).join('\n')
      const hpRes = saveHarnessProfile({
        domain: targetDomain,
        systemPromptAddendum: nextAddendum,
        evidence: item.evidence || 'In-chat human-confirmed evolution',
        profilesDir
      })
      if (hpRes?.ok) {
        writtenCount += 1
        const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: true })
        results.push({
          itemId: item.itemId,
          destination: 'harness',
          ok: true,
          action: hpRes.action || 'updated',
          id: `${hpRes.domain}@v${hpRes.profile?.version || 1}`,
          domain: hpRes.domain,
          version: hpRes.profile?.version || 1,
          canRollback: Boolean(hpRes.profile?.previousSnapshot),
          title: item.title,
          type: item.type,
          savedAt: Date.now(),
          undoneAt: null,
          ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
          ...(auditEvent ? { auditEvent } : {})
        })
      } else {
        failedCount += 1
        const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: false })
        results.push({
          itemId: item.itemId,
          destination: 'harness',
          ok: false,
          action: 'harness_save',
          title: item.title,
          error: hpRes?.error || '写入领域 Harness Profile 失败',
          ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
          ...(auditEvent ? { auditEvent } : {})
        })
      }
      continue
    }

    // Destination 3 (default): memfw long-term vault
    if (!bridge || typeof bridge.add !== 'function') {
      failedCount += 1
      const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: false })
      results.push({
        itemId: item.itemId,
        destination: 'memfw',
        ok: false,
        action: item.action,
        title: item.title,
        error: 'memfw 写入桥接不可用',
        ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
        ...(auditEvent ? { auditEvent } : {})
      })
      continue
    }

    let res = null
    let effectiveAction = item.action
    const cliType = mapTypeForMemfwCli(item.type)
    const canonicalBody = formatCanonicalMemfwBody({
      body: item.body,
      cue: item.cue,
      evidence: item.evidence,
      scope: item.domain || defaultDomain || '',
      type: cliType,
      source: item.source || proposal.source || 'memory_proposal'
    })
    if (item.action === 'supersede' && item.targetMemoryId && typeof bridge.supersede === 'function') {
      res = await bridge
        .supersede({
          memoryId: item.targetMemoryId,
          title: item.title,
          body: canonicalBody,
          type: cliType,
          cue: item.cue,
          evidence: item.evidence,
          domain: item.domain || defaultDomain || '',
          source: item.source || proposal.source || 'memory_proposal',
          vaultRoot,
          dryRun: false
        })
        .catch((err) => ({ ok: false, error: String(err?.message || err) }))
    } else {
      effectiveAction = 'add'
      const epistemic = inferMemfwEpistemic(cliType)
      res = await bridge
        .add({
          title: item.title,
          body: canonicalBody,
          type: cliType,
          privacy: normalizePrivacy(item.privacy),
          epistemic: epistemic || undefined,
          cue: item.cue,
          evidence: item.evidence,
          domain: item.domain || defaultDomain || '',
          source: item.source || proposal.source || 'memory_proposal',
          vaultRoot,
          dryRun: false
        })
        .catch((err) => ({ ok: false, error: String(err?.message || err) }))
    }

    if (res?.ok) {
      writtenCount += 1
      if (effectiveAction === 'supersede') supersededCount += 1
      const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: true })
      results.push({
        itemId: item.itemId,
        destination: 'memfw',
        ok: true,
        action: effectiveAction,
        id: res.id || null,
        supersededMemoryId: res.supersededMemoryId || (effectiveAction === 'supersede' ? item.targetMemoryId : null),
        title: res.title || item.title,
        type: item.type,
        privacy: res.privacy || item.privacy || null,
        savedAt: Date.now(),
        undoneAt: null,
        ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
        ...(auditEvent ? { auditEvent } : {})
      })
    } else {
      failedCount += 1
      const auditEvent = emitTaintedOutcomeAudit({ wasBlocked: false, wasCommitted: false })
      results.push({
        itemId: item.itemId,
        destination: 'memfw',
        ok: false,
        action: effectiveAction,
        title: item.title,
        error: res?.error || '写入 memfw 失败',
        errorCode: res?.errorCode || null,
        tombstoned: Boolean(res?.tombstoned),
        ...(isTainted ? { tainted: true, taintSeverity: finalTaintSeverity } : {}),
        ...(auditEvent ? { auditEvent } : {})
      })
    }
  }

  const requiresSecondConfirm = Boolean(!autoCommit && blockedTaintedIds.length > 0)
  const partialCommit = Boolean(writtenCount > 0 && blockedTaintedIds.length > 0)

  return {
    ok: writtenCount > 0,
    writtenCount,
    supersededCount,
    failedCount,
    skippedCommittedCount,
    blockedTaintedIds,
    requiresSecondConfirm,
    partialCommit,
    results,
    securityAuditEvents,
    ...(writtenCount === 0 ? { error: results[0]?.error || '全部条目写入失败' } : {})
  }
}

/**
 * Undo a single committed proposal item (rolls back Harness Profile or deletes memfw memory).
 */
export async function executeUndoMemoryProposalItem({
  matchedRow = null,
  memoryId = '',
  bridge = null,
  vaultRoot = '',
  harnessProfilesDir = DEFAULT_HARNESS_PROFILES_DIR
} = {}) {
  const cleanId = String(memoryId || '').trim()
  if (!cleanId) return { ok: false, error: '缺少要撤销的条目 ID' }
  if (matchedRow?.destination === 'harness') {
    const targetDomain = matchedRow.domain || cleanId.split('@')[0]
    return rollbackHarnessProfile({ domain: targetDomain, profilesDir: harnessProfilesDir })
  }
  if (typeof bridge?.delete === 'function') {
    return bridge.delete({ memoryId: cleanId, vaultRoot, dryRun: false })
  }
  if (!bridge) {
    return deleteMemfwMemory({ memoryId: cleanId, vaultRoot, dryRun: false })
  }
  return { ok: false, error: 'memfw 撤销删除桥接不可用' }
}
