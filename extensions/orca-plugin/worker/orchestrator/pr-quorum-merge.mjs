/**
 * worker/orchestrator/pr-quorum-merge.mjs — Multi-Party Quorum Review & 4-Gate PR Auto-Merge (v13.1).
 *
 * Fail-closed merge gate requiring ALL 4 gates to pass before merging any GitHub PR:
 *   Gate 1 — Multi-Party Cross-Vendor Quorum: >= N distinct reviewer vendors (default 2),
 *            all strictly !== implementerVendor, unanimous APPROVE/APPROVE_WITH_NITS with
 *            P0=0 && P1=0 on the exact reviewed commit SHA.
 *   Gate 2 — Local Deterministic Verification: `sa-verify` receipt (or test verification) PASS.
 *   Gate 3 — GitHub Remote State & CI: PR is OPEN, non-Draft, MERGEABLE (no conflicts),
 *            all statusCheckRollup checks green, and remote `headRefOid` matches reviewed SHA.
 *   Gate 4 — Safe Merge Execution: posts structured quorum audit receipt comment and merges
 *            via `gh pr merge` (`squash|merge|rebase`), NEVER `--admin` and NEVER `--force`.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseReviewIssueCounts } from './peer-review-loop.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_PR_QUORUM_SIZE = 2
export const MAX_PR_QUORUM_SIZE = 4
export const DEFAULT_PR_MERGE_METHOD = 'squash'
export const VALID_PR_MERGE_METHODS = new Set(['squash', 'merge', 'rebase'])
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SAFE_SHA_RE = /^[0-9a-f]{7,40}$/i

const FAILING_CHECK_STATES = new Set([
  'FAILURE',
  'FAILED',
  'ERROR',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'STALE'
])
const PENDING_CHECK_STATES = new Set(['PENDING', 'IN_PROGRESS', 'QUEUED', 'WAITING', 'REQUESTED', 'EXPECTED'])
const PASSING_CHECK_STATES = new Set(['SUCCESS', 'PASSED', 'NEUTRAL', 'SKIPPED', 'COMPLETED'])

export function sanitizeRepoSlug(raw) {
  const s = String(raw || '').trim()
  return SAFE_REPO_SLUG_RE.test(s) ? s : ''
}

export function sanitizePrNumber(raw) {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

export function sanitizeMergeMethod(raw, fallback = DEFAULT_PR_MERGE_METHOD) {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_PR_MERGE_METHODS.has(s) ? s : fallback
}

export function clampQuorumSize(raw, fallback = DEFAULT_PR_QUORUM_SIZE) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(2, Math.min(MAX_PR_QUORUM_SIZE, Math.floor(n)))
}

/**
 * Pick `quorumSize` (default 2) healthy reviewers from strictly distinct vendors,
 * none of which may equal `implementerVendor`.
 */
export function selectQuorumReviewers({
  implementerVendor = '',
  roster = [],
  quorumSize = DEFAULT_PR_QUORUM_SIZE,
  excludeVendors = []
} = {}) {
  const targetCount = clampQuorumSize(quorumSize, DEFAULT_PR_QUORUM_SIZE)
  const implV = String(implementerVendor || '').trim().toLowerCase()
  const excluded = new Set(
    [implV, ...(excludeVendors || []).map((v) => String(v || '').trim().toLowerCase())].filter(Boolean)
  )

  const candidates = (roster || [])
    .filter((a) => {
      if (!a || !a.id || a.available === false || a.depleted === true || a.cloudOnly === true) return false
      const v = String(a.vendor || '').trim().toLowerCase()
      return Boolean(v && !excluded.has(v))
    })
    .sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))

  const picked = []
  const seenVendors = new Set()
  for (const agent of candidates) {
    const v = String(agent.vendor || '').trim().toLowerCase()
    if (seenVendors.has(v)) continue
    seenVendors.add(v)
    picked.push(agent)
    if (picked.length >= targetCount) break
  }

  return {
    satisfied: picked.length >= targetCount,
    quorumSize: targetCount,
    reviewers: picked,
    missingCount: Math.max(0, targetCount - picked.length),
    reason:
      picked.length >= targetCount
        ? `selected_${picked.length}_distinct_vendors`
        : `only_${picked.length}_of_${targetCount}_distinct_cross_vendors_available`
  }
}

/**
 * Evaluate multi-party back-to-back review consensus.
 * Rules:
 *   - Ignores any review from `implementerVendor` (implementer may NEVER self-approve).
 *   - Deduplicates by distinct reviewer vendor (same vendor cannot vote twice).
 *   - Requires >= `quorumSize` distinct approving vendors.
 *   - Unanimous pass: EVERY participating cross-vendor review must be APPROVE / APPROVE_WITH_NITS
 *     with `P0 = 0` and `P1 = 0`.
 *   - If `headSha` is present on reviews, all participating reviews must match the same commit SHA.
 */
export function evaluateQuorumConsensus({
  implementerVendor = '',
  reviews = [],
  quorumSize = DEFAULT_PR_QUORUM_SIZE,
  expectedHeadSha = ''
} = {}) {
  const targetCount = clampQuorumSize(quorumSize, DEFAULT_PR_QUORUM_SIZE)
  const implV = String(implementerVendor || '').trim().toLowerCase()
  const cleanExpectedSha = String(expectedHeadSha || '').trim().toLowerCase()

  const byVendor = new Map()
  const ignoredSelfReviews = []
  for (const r of Array.isArray(reviews) ? reviews : []) {
    if (!r || typeof r !== 'object') continue
    const vendor = String(r.vendor || r.reviewerVendor || '').trim().toLowerCase()
    if (!vendor) continue
    if (implV && vendor === implV) {
      ignoredSelfReviews.push({ agentId: r.agentId || r.reviewerAgent || '', vendor })
      continue
    }
    const parsed = parseReviewIssueCounts(r.text || r.summary || '')
    const verdict = r.verdict ? String(r.verdict).trim().toUpperCase() : parsed.verdict
    const p0Count = typeof r.p0Count === 'number' ? Math.max(0, r.p0Count) : parsed.p0Count
    const p1Count = typeof r.p1Count === 'number' ? Math.max(0, r.p1Count) : parsed.p1Count
    const p2Count = typeof r.p2Count === 'number' ? Math.max(0, r.p2Count) : parsed.p2Count
    const headSha = String(r.headSha || '').trim().toLowerCase()

    // Keep latest review per distinct vendor
    byVendor.set(vendor, {
      agentId: String(r.agentId || r.reviewerAgent || vendor),
      vendor,
      verdict,
      p0Count,
      p1Count,
      p2Count,
      headSha,
      summary: String(r.summary || r.text || '').trim().slice(0, 260)
    })
  }

  const normalized = Array.from(byVendor.values())
  const distinctVendors = normalized.map((x) => x.vendor)
  const totalP0 = normalized.reduce((acc, x) => acc + x.p0Count, 0)
  const totalP1 = normalized.reduce((acc, x) => acc + x.p1Count, 0)
  const totalP2 = normalized.reduce((acc, x) => acc + x.p2Count, 0)

  const blockingReviews = normalized.filter(
    (x) =>
      !(x.verdict === 'APPROVE' || x.verdict === 'APPROVE_WITH_NITS') ||
      x.p0Count > 0 ||
      x.p1Count > 0
  )
  const approvedCount = normalized.length - blockingReviews.length

  // SHA consistency check
  const shas = Array.from(new Set(normalized.map((x) => x.headSha).filter(Boolean)))
  const shaMismatch =
    shas.length > 1 ||
    Boolean(cleanExpectedSha && shas.length > 0 && !shas.every((s) => cleanExpectedSha.startsWith(s) || s.startsWith(cleanExpectedSha)))

  if (shaMismatch) {
    return {
      passed: false,
      status: 'sha_mismatch',
      quorumSize: targetCount,
      distinctVendors,
      reviews: normalized,
      approvedCount,
      blockingReviews,
      ignoredSelfReviews,
      totalP0,
      totalP1,
      totalP2,
      reviewedHeadSha: shas[0] || '',
      reason: `quorum_reviews_head_sha_mismatch (${shas.join(', ')})`
    }
  }

  if (blockingReviews.length > 0) {
    return {
      passed: false,
      status: 'changes_requested',
      quorumSize: targetCount,
      distinctVendors,
      reviews: normalized,
      approvedCount,
      blockingReviews,
      ignoredSelfReviews,
      totalP0,
      totalP1,
      totalP2,
      reviewedHeadSha: shas[0] || cleanExpectedSha || '',
      reason: `${blockingReviews.length}_reviewer(s)_blocked (P0=${totalP0}, P1=${totalP1})`
    }
  }

  if (approvedCount < targetCount) {
    return {
      passed: false,
      status: 'insufficient_quorum',
      quorumSize: targetCount,
      distinctVendors,
      reviews: normalized,
      approvedCount,
      blockingReviews,
      ignoredSelfReviews,
      totalP0,
      totalP1,
      totalP2,
      reviewedHeadSha: shas[0] || cleanExpectedSha || '',
      reason: `approved_${approvedCount}_of_${targetCount}_required_distinct_vendors`
    }
  }

  return {
    passed: true,
    status: 'quorum_approved',
    quorumSize: targetCount,
    distinctVendors,
    reviews: normalized,
    approvedCount,
    blockingReviews: [],
    ignoredSelfReviews,
    totalP0,
    totalP1,
    totalP2,
    reviewedHeadSha: shas[0] || cleanExpectedSha || '',
    reason: `unanimous_${approvedCount}_vendor_quorum_approved`
  }
}

/**
 * Inspect `statusCheckRollup` from `gh pr view --json statusCheckRollup`.
 */
export function evaluateRemoteCiChecks(statusCheckRollup = []) {
  const list = Array.isArray(statusCheckRollup) ? statusCheckRollup : []
  const failing = []
  const pending = []
  const passed = []

  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name || item.context || item.workflowName || 'check').trim()
    const conclusion = String(item.conclusion || '').trim().toUpperCase()
    const status = String(item.status || item.state || '').trim().toUpperCase()

    if (FAILING_CHECK_STATES.has(conclusion) || FAILING_CHECK_STATES.has(status)) {
      failing.push({ name, state: conclusion || status })
    } else if (
      (!conclusion && PENDING_CHECK_STATES.has(status)) ||
      PENDING_CHECK_STATES.has(conclusion)
    ) {
      pending.push({ name, state: status || conclusion })
    } else if (PASSING_CHECK_STATES.has(conclusion) || PASSING_CHECK_STATES.has(status)) {
      passed.push({ name, state: conclusion || status })
    } else if (status || conclusion) {
      pending.push({ name, state: conclusion || status })
    }
  }

  return {
    ok: failing.length === 0 && pending.length === 0,
    total: list.length,
    passedCount: passed.length,
    failing,
    pending
  }
}

/**
 * Evaluate all 4 fail-closed gates required before auto-merging a GitHub PR.
 */
export function evaluatePrAutoMergeGates({
  quorumResult = null,
  verifyReceipt = null,
  prStatus = null,
  expectedHeadSha = '',
  mergeMethod = DEFAULT_PR_MERGE_METHOD
} = {}) {
  const blockedReasons = []

  // Gate 1: Multi-party quorum
  const quorumOk = Boolean(quorumResult?.passed === true)
  if (!quorumOk) {
    blockedReasons.push(`Gate 1 (多方会审) 未通过：${quorumResult?.reason || 'missing_quorum_result'}`)
  }

  // Gate 2: Local deterministic verification (`sa-verify` or test receipt)
  const verifyOk = Boolean(
    verifyReceipt &&
      (String(verifyReceipt.verdict || '').toUpperCase() === 'PASS' ||
        (verifyReceipt.ok === true && Number(verifyReceipt.exitCode ?? 0) === 0))
  )
  if (!verifyOk) {
    blockedReasons.push('Gate 2 (本地验证) 未通过：缺少通过的 sa-verify / 测试收据')
  }

  // Gate 3: Remote PR state, conflict check, CI checks, and headRefOid SHA pin
  const state = String(prStatus?.state || '').toUpperCase()
  const isDraft = Boolean(prStatus?.isDraft)
  const mergeable = String(prStatus?.mergeable || '').toUpperCase()
  const remoteSha = String(prStatus?.headRefOid || '').trim().toLowerCase()
  const pinnedSha = String(expectedHeadSha || quorumResult?.reviewedHeadSha || '').trim().toLowerCase()

  const remoteStateOk = state === 'OPEN' && !isDraft && mergeable === 'MERGEABLE'
  if (!prStatus) {
    blockedReasons.push('Gate 3 (远端 PR 状态) 未通过：未能读取 GitHub PR 状态')
  } else {
    if (state !== 'OPEN') blockedReasons.push(`Gate 3: PR 状态为 ${state || 'UNKNOWN'}（非 OPEN）`)
    if (isDraft) blockedReasons.push('Gate 3: PR 仍处于 Draft 草稿状态')
    if (mergeable !== 'MERGEABLE') blockedReasons.push(`Gate 3: PR 存在冲突或不可合并（mergeable=${mergeable || 'UNKNOWN'}）`)
  }

  const shaMatchOk = Boolean(
    remoteSha &&
      SAFE_SHA_RE.test(remoteSha) &&
      (!pinnedSha || remoteSha.startsWith(pinnedSha) || pinnedSha.startsWith(remoteSha))
  )
  if (!shaMatchOk) {
    blockedReasons.push(
      `Gate 3 (SHA 一致性) 失败：远端 HEAD (${remoteSha || 'empty'}) 与会审 SHA (${pinnedSha || 'empty'}) 不一致，拒绝合并未审新提交`
    )
  }

  const ciEval = evaluateRemoteCiChecks(prStatus?.statusCheckRollup || [])
  if (!ciEval.ok) {
    const fNames = ciEval.failing.map((c) => `${c.name}:${c.state}`).join(', ')
    const pNames = ciEval.pending.map((c) => `${c.name}:${c.state}`).join(', ')
    blockedReasons.push(
      `Gate 3 (远端 CI) 未全绿：${[fNames ? `失败(${fNames})` : '', pNames ? `运行中(${pNames})` : ''].filter(Boolean).join(' · ')}`
    )
  }

  // Gate 4: Safe merge method
  const cleanMethod = sanitizeMergeMethod(mergeMethod, '')
  const methodOk = Boolean(cleanMethod)
  if (!methodOk) {
    blockedReasons.push(`Gate 4: 不支持的合并方式 "${mergeMethod}"`)
  }

  return {
    canMerge: blockedReasons.length === 0,
    mergeMethod: cleanMethod || DEFAULT_PR_MERGE_METHOD,
    blockedReasons,
    gates: {
      quorum: quorumOk,
      verification: verifyOk,
      remotePr: remoteStateOk,
      shaMatch: shaMatchOk,
      ciChecks: ciEval.ok,
      ciSummary: ciEval
    }
  }
}

/**
 * Format a concise, auditable Chinese/English Markdown quorum receipt comment for the PR.
 */
export function formatQuorumMergeReceiptComment({
  prNumber,
  repoSlug,
  quorumResult,
  verifyReceipt = null,
  mergeMethod = DEFAULT_PR_MERGE_METHOD
} = {}) {
  const rows = (quorumResult?.reviews || [])
    .map(
      (r) =>
        `| \`${r.vendor}\` | \`${r.agentId}\` | **${r.verdict}** | P0=${r.p0Count} / P1=${r.p1Count} / P2=${r.p2Count} |`
    )
    .join('\n')
  const shaLine = quorumResult?.reviewedHeadSha ? `\`${quorumResult.reviewedHeadSha.slice(0, 12)}\`` : '—'
  const receiptSha = verifyReceipt?.receiptSha256 ? `\`${String(verifyReceipt.receiptSha256).slice(0, 16)}\`` : 'PASS'
  return [
    `### Conductor 多方会审自动合并收据（${repoSlug || ''} #${prNumber || ''}）`,
    '',
    `- **会审共识**：${quorumResult?.approvedCount || 0} 方独立跨厂商全票通过（P0=0 / P1=0）`,
    `- **锁定提交 SHA**：${shaLine}`,
    `- **本地验证收据**：${receiptSha}`,
    `- **合并策略**：\`${mergeMethod}\`（非 \`--admin\`、非 \`--force\`）`,
    '',
    '| 审查厂商 | Agent | 结论 | 严重问题统计 |',
    '|---|---|---|---|',
    rows
  ].join('\n')
}

/**
 * Fetch live GitHub PR status via `gh pr view` (strict argument array, zero shell interpolation).
 */
export async function fetchPrStatusViaGh({
  repoSlug,
  prNumber,
  cwd = undefined,
  execFileFn = execFileAsync,
  timeoutMs = 15_000
} = {}) {
  const cleanRepo = sanitizeRepoSlug(repoSlug)
  const cleanPr = sanitizePrNumber(prNumber)
  if (!cleanRepo) return { ok: false, error: `Invalid repoSlug "${repoSlug}"` }
  if (!cleanPr) return { ok: false, error: `Invalid prNumber "${prNumber}"` }

  try {
    const { stdout } = await execFileFn(
      'gh',
      [
        'pr',
        'view',
        String(cleanPr),
        '--repo',
        cleanRepo,
        '--json',
        'number,title,state,isDraft,mergeable,mergeStateStatus,headRefName,headRefOid,baseRefName,url,statusCheckRollup'
      ],
      { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }
    )
    const pr = JSON.parse(String(stdout || '{}'))
    return { ok: true, pr }
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err).trim().slice(0, 320) }
  }
}

/**
 * End-to-end 4-gate fail-closed PR merge executor.
 * Posts the quorum audit receipt comment and executes `gh pr merge` ONLY when all 4 gates pass.
 */
export async function executeQuorumPrMerge({
  repoSlug,
  prNumber,
  cwd = undefined,
  quorumResult,
  verifyReceipt = null,
  expectedHeadSha = '',
  mergeMethod = DEFAULT_PR_MERGE_METHOD,
  deleteBranch = true,
  postComment = true,
  dryRun = false,
  execFileFn = execFileAsync
} = {}) {
  const cleanRepo = sanitizeRepoSlug(repoSlug)
  const cleanPr = sanitizePrNumber(prNumber)
  if (!cleanRepo) return { ok: false, merged: false, blockedReasons: [`Invalid repoSlug "${repoSlug}"`] }
  if (!cleanPr) return { ok: false, merged: false, blockedReasons: [`Invalid prNumber "${prNumber}"`] }

  const fetched = await fetchPrStatusViaGh({ repoSlug: cleanRepo, prNumber: cleanPr, cwd, execFileFn })
  if (!fetched.ok) {
    return {
      ok: false,
      merged: false,
      blockedReasons: [`无法查询 GitHub PR #${cleanPr}：${fetched.error}`]
    }
  }

  const gateEval = evaluatePrAutoMergeGates({
    quorumResult,
    verifyReceipt,
    prStatus: fetched.pr,
    expectedHeadSha: expectedHeadSha || quorumResult?.reviewedHeadSha || '',
    mergeMethod
  })

  if (!gateEval.canMerge) {
    return {
      ok: false,
      merged: false,
      pr: fetched.pr,
      gates: gateEval.gates,
      blockedReasons: gateEval.blockedReasons
    }
  }

  const commentBody = formatQuorumMergeReceiptComment({
    prNumber: cleanPr,
    repoSlug: cleanRepo,
    quorumResult,
    verifyReceipt,
    mergeMethod: gateEval.mergeMethod
  })

  const mergeArgs = [
    'pr',
    'merge',
    String(cleanPr),
    '--repo',
    cleanRepo,
    `--${gateEval.mergeMethod}`,
    ...(deleteBranch ? ['--delete-branch'] : [])
  ]

  if (dryRun) {
    return {
      ok: true,
      merged: false,
      dryRun: true,
      pr: fetched.pr,
      gates: gateEval.gates,
      mergeArgs,
      commentBody
    }
  }

  let commentPosted = false
  if (postComment) {
    try {
      await execFileFn('gh', ['pr', 'comment', String(cleanPr), '--repo', cleanRepo, '--body', commentBody], {
        cwd,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024
      })
      commentPosted = true
    } catch {
      // Non-fatal: do not lose merge if comment fails due to transient API blip
    }
  }

  try {
    const { stdout } = await execFileFn('gh', mergeArgs, {
      cwd,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024
    })
    return {
      ok: true,
      merged: true,
      commentPosted,
      pr: fetched.pr,
      gates: gateEval.gates,
      mergeMethod: gateEval.mergeMethod,
      stdout: String(stdout || '').trim()
    }
  } catch (err) {
    return {
      ok: false,
      merged: false,
      commentPosted,
      pr: fetched.pr,
      gates: gateEval.gates,
      blockedReasons: [`gh pr merge 执行失败：${String(err?.stderr || err?.message || err).trim().slice(0, 320)}`]
    }
  }
}
