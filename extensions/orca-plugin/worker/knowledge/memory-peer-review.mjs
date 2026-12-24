/**
 * worker/knowledge/memory-peer-review.mjs — Autonomous Dual-Gate Memory Peer Reviewer (v13.0).
 *
 * Enables zero-confirmation `memfw` memory persistence while strictly enforcing:
 *   1. Scope Boundary: ONLY `destination === 'memfw'` is eligible for autonomous commit.
 *      `skill` and `harness` mutations ALWAYS defer to explicit human confirmation.
 *   2. Security Hard Gate (DET-13 invariant): Any item failing `taintCheckMemoryProposal`
 *      is HARD-BLOCKED (`blocked: true, autoCommitted: false`) and NEVER auto-committed.
 *   3. 2-Pass Peer Review Consensus:
 *      - Pass 1 (Deterministic Quality, Dedup & Evidence): drops empty/ephemeral chatter
 *        and existing duplicates (`recommendedAction === 'skip'`), and checks grounding.
 *      - Pass 2 (Independent Gate 4 / Cross-Model Peer Reviewer): invokes `evaluateMemoryGate`
 *        (independent from the Super-Agent Brain) when available; when offline (`SKIPPED`),
 *        falls back to strict deterministic evidence consensus so low-signal noise never
 *        floods `memfw`.
 */

import { sanitizeFindingsForAudit, taintCheckMemoryProposal } from './security-guard.mjs'

const EPHEMERAL_NOISE_RE =
  /^(?:已派发|正在运行|等待结果|后台运行中|已启动\s*\d+\s*个|收到|好的|请稍候|dispatched|running in background|working on it)/i

const CONCRETE_TECH_SIGNAL_RE =
  /(?:[a-zA-Z0-9_-]+\.(?:mjs|js|ts|tsx|py|go|rs|json|yaml|yml|toml|md|sh|sql)\b|`[^`]{3,}`|\b[0-9a-f]{7,40}\b|\b(?:exit\s*=?\s*\d+|HTTP\s+\d{3}|P[012]\b|PASS|FAIL|CVE-\d+|v\d+\.\d+))/i

/**
 * Detect short or ephemeral status-chatter text that should never enter long-term `memfw`.
 */
export function isEphemeralMemoryNoise(item = {}) {
  const title = String(item?.title || '').trim()
  const body = String(item?.body || item?.content || '').trim()
  if (title.length < 4 || body.length < 24) return true
  if (EPHEMERAL_NOISE_RE.test(title) || EPHEMERAL_NOISE_RE.test(body)) return true
  return false
}

/**
 * Evaluate whether a candidate memory is backed by concrete verifiable evidence from the turn.
 */
export function evaluateMemoryEvidenceStrength(item = {}, turnEvidence = {}) {
  const reasons = []
  const evidenceText = String(item?.evidence || '').trim()
  const body = String(item?.body || item?.content || '').trim()
  if (evidenceText.length >= 6) reasons.push('explicit_evidence_field')
  if (item?.source === 'event_distilled' || item?.origin === 'event_distilled') {
    reasons.push('event_ledger_distilled')
  }
  if (turnEvidence?.verifiedPass) reasons.push('turn_verified_pass')
  if (Number(turnEvidence?.changedFileCount || 0) > 0) reasons.push('turn_changed_files')
  if (Number(turnEvidence?.workerCalls || 0) > 0) reasons.push('turn_worker_executed')
  if (turnEvidence?.reviewApproved) reasons.push('cross_vendor_review_approved')
  if (turnEvidence?.hasCommitHash) reasons.push('turn_git_commit')
  if (body.length >= 44 && CONCRETE_TECH_SIGNAL_RE.test(`${item?.title || ''} ${body}`)) {
    reasons.push('concrete_technical_anchor')
  }
  return {
    strong: reasons.length > 0,
    score: Math.min(1, Number((reasons.length * 0.35).toFixed(2))),
    reasons
  }
}

/**
 * Run 2-pass autonomous peer review over a staged `MemoryProposalBundle`.
 * Never mutates the input bundle; returns structured routing decisions:
 *   - `approvedItems`: clean `memfw` items approved for `commitMemoryProposal(..., { autoCommit: true })`
 *   - `rejectedItems`: tainted, noisy, duplicate, or peer-rejected items (never committed)
 *   - `deferredItems`: non-`memfw` items (`skill` / `harness`) deferred to optional human confirmation
 */
export async function peerReviewMemoryProposalBundle({
  bundle,
  turnEvidence = {},
  memoryGateEvaluator = null,
  policy = null,
  fetchImpl = undefined,
  minPeerScore = 0.55
} = {}) {
  const items = Array.isArray(bundle?.items) ? bundle.items : []
  const approvedItems = []
  const rejectedItems = []
  const deferredItems = []
  const securityAuditEvents = []
  const decisions = []

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const dest = String(item.destination || 'memfw').trim().toLowerCase()

    // 1. Scope boundary: only `memfw` may auto-commit; `skill` and `harness` always defer to human
    if (dest !== 'memfw') {
      deferredItems.push(item)
      decisions.push({
        itemId: item.id,
        title: item.title,
        destination: dest,
        decision: 'defer_to_human',
        reviewer: 'scope-boundary',
        reason: `destination=${dest} requires explicit human confirmation`
      })
      continue
    }

    // 2. Hard Security Gate (DET-13 invariant — NEVER auto-commit tainted items)
    const liveTaint = taintCheckMemoryProposal({
      title: item.title,
      body: item.body,
      cue: item.cue,
      evidence: item.evidence,
      source: item.source || bundle?.source || 'brain_reply',
      provenance: item.provenance || item.source || bundle?.source || 'brain_reply'
    })
    const isTainted = Boolean(item.tainted || liveTaint.tainted)
    if (isTainted) {
      const mergedFindings = sanitizeFindingsForAudit([
        ...(Array.isArray(item.taintFindings) ? item.taintFindings : []),
        ...(Array.isArray(liveTaint.findings) ? liveTaint.findings : [])
      ])
      securityAuditEvents.push({
        type: 'security.memory_tainted',
        blocked: true,
        autoCommitted: false,
        attemptedAutoCommit: true,
        itemId: item.id,
        severity: liveTaint.severity !== 'none' ? liveTaint.severity : item.taintSeverity || 'high',
        findings: mergedFindings,
        reasons: liveTaint.reasons?.length ? liveTaint.reasons : item.taintReasons || ['tainted_memory_proposal']
      })
      rejectedItems.push({
        item,
        reason: 'security_tainted_blocked',
        blocked: true
      })
      decisions.push({
        itemId: item.id,
        title: item.title,
        destination: dest,
        decision: 'reject_tainted',
        reviewer: 'security-guard',
        reason: 'blocked by taintCheckMemoryProposal (auto-commit forbidden)'
      })
      continue
    }

    // 3. Pass 1: Deterministic Quality, Deduplication & Evidence Check
    if (isEphemeralMemoryNoise(item)) {
      rejectedItems.push({ item, reason: 'ephemeral_or_trivial_noise', blocked: false })
      decisions.push({
        itemId: item.id,
        title: item.title,
        destination: dest,
        decision: 'reject_noise',
        reviewer: 'deterministic-quality-filter',
        reason: 'too short or ephemeral status chatter'
      })
      continue
    }

    if (String(item.recommendedAction || '').toLowerCase() === 'skip') {
      rejectedItems.push({ item, reason: 'duplicate_in_memfw', blocked: false })
      decisions.push({
        itemId: item.id,
        title: item.title,
        destination: dest,
        decision: 'reject_duplicate',
        reviewer: 'memfw-dedup-check',
        reason: 'similar memory already exists (recommendedAction=skip)'
      })
      continue
    }

    const evidenceStrength = evaluateMemoryEvidenceStrength(item, turnEvidence)

    // 4. Pass 2: Independent Gate 4 / Cross-Model Peer Reviewer (non-Brain)
    //    Reuses `item.memoryGate` if already evaluated during staging; otherwise invokes
    //    `evaluateMemoryGate` with the exact `candidateFact` contract.
    let peerVerdict = 'SKIPPED'
    let peerScore = null
    let peerReason = ''
    let peerReviewer = 'deterministic-evidence-consensus'
    let gateRes = item.memoryGate && item.memoryGate.status && item.memoryGate.status !== 'SKIPPED' ? item.memoryGate : null

    if (!gateRes && typeof memoryGateEvaluator === 'function') {
      try {
        const candidateFact = [
          item.title,
          item.body,
          item.evidence ? `Evidence: ${item.evidence}` : ''
        ]
          .filter(Boolean)
          .join('\n')
        gateRes = await memoryGateEvaluator({
          mode: 'enforce',
          policy,
          existingMemories: Array.isArray(item.similarMemories) ? item.similarMemories : [],
          candidateFact,
          fetchImpl
        })
      } catch {
        gateRes = null
      }
    }

    if (gateRes && gateRes.status && gateRes.status !== 'SKIPPED') {
      peerVerdict = String(gateRes.status).toUpperCase()
      peerScore =
        typeof gateRes.worthSavingProb === 'number' && Number.isFinite(gateRes.worthSavingProb)
          ? gateRes.worthSavingProb
          : typeof gateRes.score === 'number' && Number.isFinite(gateRes.score)
            ? gateRes.score
            : typeof gateRes.confidence === 'number' && Number.isFinite(gateRes.confidence)
              ? gateRes.confidence
              : null
      peerReason = String(gateRes.reason || gateRes.advisory || '').trim()
      peerReviewer = String(gateRes.engine || gateRes.backend || 'gate4-peer-reviewer')
      const rejectedByGate =
        gateRes.shouldSkip === true ||
        gateRes.shouldBlock === true ||
        String(gateRes.action || '').toLowerCase() === 'skip_duplicate' ||
        peerVerdict === 'FAIL' ||
        (peerScore !== null && peerScore < minPeerScore)
      if (rejectedByGate) {
        rejectedItems.push({ item, reason: 'peer_gate_rejected', blocked: false })
        decisions.push({
          itemId: item.id,
          title: item.title,
          destination: dest,
          decision: 'reject_peer_review',
          reviewer: peerReviewer,
          score: peerScore,
          reason: peerReason || `Gate 4 rejected (status=${peerVerdict}, action=${gateRes.action || 'skip'}, prob=${peerScore})`
        })
        continue
      }
    }

    // If independent peer model was offline/skipped, require strong deterministic evidence
    if (peerVerdict === 'SKIPPED' && !evidenceStrength.strong) {
      rejectedItems.push({ item, reason: 'insufficient_evidence', blocked: false })
      decisions.push({
        itemId: item.id,
        title: item.title,
        destination: dest,
        decision: 'reject_unverified',
        reviewer: 'deterministic-evidence-consensus',
        reason: 'no concrete turn/file/test evidence and peer model unavailable'
      })
      continue
    }

    const effectiveAction =
      gateRes?.shouldSupersede && gateRes?.suggestedTargetId
        ? 'supersede'
        : item.action || (item.recommendedAction === 'supersede' ? 'supersede' : 'add')
    const effectiveTargetId =
      effectiveAction === 'supersede' ? gateRes?.suggestedTargetId || item.suggestedTargetId || null : null

    approvedItems.push({
      ...item,
      action: effectiveAction,
      suggestedTargetId: effectiveTargetId,
      targetMemoryId: effectiveTargetId,
      selected: true,
      peerReviewed: true,
      peerReviewer
    })
    decisions.push({
      itemId: item.id,
      title: item.title,
      destination: dest,
      decision: 'approve_auto_commit',
      reviewer: peerReviewer,
      score: peerScore,
      evidenceReasons: evidenceStrength.reasons,
      reason: peerReason || `passed dual-gate peer review (${evidenceStrength.reasons.join(', ') || peerVerdict})`
    })
  }

  return {
    approvedItems,
    rejectedItems,
    deferredItems,
    securityAuditEvents,
    summary: {
      total: items.length,
      approvedCount: approvedItems.length,
      rejectedCount: rejectedItems.length,
      deferredCount: deferredItems.length,
      taintedBlockedCount: rejectedItems.filter((r) => r.reason === 'security_tainted_blocked').length,
      reviewedAt: Date.now(),
      decisions
    }
  }
}
