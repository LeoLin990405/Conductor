/**
 * worker/decision/playbook-distiller.mjs — FuguNano Pair Experience, Team Assembly & Qwen Playbook Distiller (v12.7.0)
 *
 * Extracted from fugunano-learner.mjs so experience ledger I/O stays cleanly separated from
 * cross-vendor pair assembly and offline playbook distillation.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_PIPELINE_LOCAL_MODELS,
  resolveModelPipeline,
  runPipelineTextJson
} from './model-pipeline.mjs'
import {
  AUTO_PROMOTE_MIN_SUCCESS_PCT,
  AUTO_PROMOTE_MIN_VERIFIED,
  DEFAULT_EXPERIENCE_PATH,
  DEFAULT_LOCAL_OLLAMA_MODEL,
  DEFAULT_LOCAL_OLLAMA_URL,
  DEFAULT_LOCAL_QWEN_35B_URL,
  DEFAULT_PLAYBOOK_PATH,
  FUGUNANO_ROLE_PRIORS,
  cleanToken,
  computeShadowTelemetry,
  ensureParentDir,
  loadRoutingExperience,
  loadRoutingPlaybook,
  makeRuleId,
  recommendForRole,
  saveRoutingPlaybook,
  summarizeComboStats,
  writeFileAtomic0600
} from './experience-ledger.mjs'
/**
 * FuguNano / AgOS Team Assembly (`generation ≠ review` hard separation + honesty gate).
 * Pairs a write-role Implementer with a strictly cross-vendor Reviewer; if no second vendor
 * is available & non-depleted, reports honestly instead of fabricating one.
 */
export const DEFAULT_PAIR_EXPERIENCE_PATH = path.join(os.homedir(), '.conductor', 'pair-experience.jsonl')
const PAIR_HALF_LIFE_DAYS = 14
const MAX_PAIR_LEDGER_ENTRIES = 600

export function makePairKey(implementAgent, reviewAgent, { implementEffort = 'auto', reviewEffort = 'auto' } = {}) {
  const impl = String(implementAgent || '').trim().toLowerCase()
  const rev = String(reviewAgent || '').trim().toLowerCase()
  if (!impl || !rev) return ''
  const ie = String(implementEffort || 'auto').trim().toLowerCase() || 'auto'
  const re = String(reviewEffort || 'auto').trim().toLowerCase() || 'auto'
  return `${impl}@${ie}__${rev}@${re}`
}

export function loadPairExperience({ pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH, limit = MAX_PAIR_LEDGER_ENTRIES } = {}) {
  try {
    if (!pairLedgerPath || !fs.existsSync(pairLedgerPath)) return []
    const lines = fs.readFileSync(pairLedgerPath, 'utf8').split(/\r?\n/).filter(Boolean)
    const slice = limit > 0 ? lines.slice(-limit) : lines
    const out = []
    for (const ln of slice) {
      try {
        const obj = JSON.parse(ln)
        if (obj && typeof obj === 'object' && obj.implementAgent && obj.reviewAgent) out.push(obj)
      } catch {
        // skip corrupt line
      }
    }
    return out
  } catch {
    return []
  }
}

export function recordPairExperience({
  implementAgent,
  implementVendor = '',
  implementEffort = 'auto',
  reviewAgent,
  reviewVendor = '',
  reviewEffort = 'auto',
  repo = '',
  role = 'implement',
  reviewVerdict = 'unknown',
  foundRealIssues = null,
  reworkRounds = 0,
  finalVerifyPassed = null,
  elapsedMs = 0,
  failoverCount = 0,
  costTier = 'standard',
  pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH,
  now = Date.now()
} = {}) {
  const impl = String(implementAgent || '').trim()
  const rev = String(reviewAgent || '').trim()
  if (!impl || !rev) return { ok: false, error: 'missing_pair_agents' }
  const pairKey = makePairKey(impl, rev, { implementEffort, reviewEffort })
  const verdictNorm = String(reviewVerdict || 'unknown').trim().toLowerCase()
  const inferredFound =
    typeof foundRealIssues === 'boolean'
      ? foundRealIssues
      : verdictNorm === 'changes_requested' || verdictNorm === 'rejected'
  const entry = {
    ts: Number(now) || Date.now(),
    pairKey,
    implementAgent: impl,
    implementVendor: String(implementVendor || '').trim().toLowerCase(),
    implementEffort: String(implementEffort || 'auto').trim().toLowerCase(),
    reviewAgent: rev,
    reviewVendor: String(reviewVendor || '').trim().toLowerCase(),
    reviewEffort: String(reviewEffort || 'auto').trim().toLowerCase(),
    repo: String(repo || '').trim().toLowerCase(),
    role: String(role || 'implement').trim().toLowerCase(),
    reviewVerdict: verdictNorm,
    foundRealIssues: inferredFound,
    reworkRounds: Math.max(0, Number(reworkRounds) || 0),
    finalVerifyPassed: typeof finalVerifyPassed === 'boolean' ? finalVerifyPassed : null,
    elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0)),
    failoverCount: Math.max(0, Math.round(Number(failoverCount) || 0)),
    costTier: String(costTier || 'standard').trim().toLowerCase()
  }
  try {
    fs.mkdirSync(path.dirname(pairLedgerPath), { recursive: true, mode: 0o700 })
    fs.appendFileSync(pairLedgerPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { ok: true, entry, path: pairLedgerPath }
  } catch (err) {
    return { ok: false, error: String(err?.message || err), entry }
  }
}

/**
 * Aggregate time-decayed posterior utility for `(implementAgent, reviewAgent)` pairs,
 * rewarding verified passes, true issue catches without excessive rework, and low failover/latency,
 * while retaining a bounded exploration bonus for undersampled cross-vendor pairs.
 */
export function summarizePairExperience(entries = [], { implementAgent = null, repo = null, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const implFilter = implementAgent ? String(implementAgent).trim().toLowerCase() : null
  const repoFilter = repo ? String(repo).trim().toLowerCase() : null
  const buckets = new Map()
  let totalWeight = 0

  for (const e of list) {
    if (!e?.implementAgent || !e?.reviewAgent) continue
    const eImpl = String(e.implementAgent).trim().toLowerCase()
    const eRev = String(e.reviewAgent).trim().toLowerCase()
    if (implFilter && eImpl !== implFilter) continue
    const ageDays = Math.max(0, (now - Number(e.ts || now)) / 86_400_000)
    const decay = Math.pow(0.5, ageDays / PAIR_HALF_LIFE_DAYS)
    const repoBoost = repoFilter && e.repo && e.repo === repoFilter ? 1.35 : 1.0
    const w = decay * repoBoost
    totalWeight += w

    // Per-observation quality reward in [0, 1]
    let reward = 0.58
    if (e.finalVerifyPassed === true) reward = 0.92
    else if (e.finalVerifyPassed === false) reward = 0.15
    else if (e.reviewVerdict === 'approved') reward = 0.84
    else if (e.reviewVerdict === 'changes_requested') reward = e.foundRealIssues ? 0.78 : 0.45
    else if (e.reviewVerdict === 'rejected') reward = e.foundRealIssues ? 0.72 : 0.35
    else if (e.reviewVerdict === 'unknown') reward = 0.48

    const reworkPenalty = Math.min(0.28, Math.max(0, Number(e.reworkRounds || 0)) * 0.08)
    const failoverPenalty = Math.min(0.25, Math.max(0, Number(e.failoverCount || 0)) * 0.12)
    const latencyPenalty = Number(e.elapsedMs || 0) > 900_000 ? 0.06 : 0
    const netReward = Math.max(0.05, Math.min(1.0, reward - reworkPenalty - failoverPenalty - latencyPenalty))

    const key = `${eImpl}__${eRev}`
    const cur = buckets.get(key) || {
      key,
      implementAgent: e.implementAgent,
      reviewAgent: e.reviewAgent,
      samples: 0,
      weightSum: 0,
      rewardSum: 0,
      verifiedPasses: 0,
      verifiedFails: 0,
      catches: 0,
      failovers: 0
    }
    cur.samples += 1
    cur.weightSum += w
    cur.rewardSum += w * netReward
    if (e.finalVerifyPassed === true) cur.verifiedPasses += 1
    if (e.finalVerifyPassed === false) cur.verifiedFails += 1
    if (e.foundRealIssues) cur.catches += 1
    cur.failovers += Math.max(0, Number(e.failoverCount || 0))
    buckets.set(key, cur)
  }

  const out = []
  for (const b of buckets.values()) {
    // Bayesian shrinkage toward 0.60 prior (strength = 1.5 pseudo-counts)
    const posteriorMean = (b.rewardSum + 1.5 * 0.6) / (b.weightSum + 1.5)
    const exploreBonus = Math.min(0.18, 0.22 * Math.sqrt(Math.log(Math.max(2, totalWeight + 2)) / (b.weightSum + 1)))
    const utilityScore = Number((posteriorMean * 10 + exploreBonus * 4).toFixed(3))
    out.push({
      ...b,
      posteriorMean: Number(posteriorMean.toFixed(3)),
      exploreBonus: Number(exploreBonus.toFixed(3)),
      utilityScore
    })
  }
  return out.sort((a, b) => b.utilityScore - a.utilityScore)
}

export function getPairExperienceSnapshot({ pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH, repo = null } = {}) {
  const entries = loadPairExperience({ pairLedgerPath, limit: MAX_PAIR_LEDGER_ENTRIES })
  const topPairs = summarizePairExperience(entries, { repo }).slice(0, 12)
  return {
    sampleCount: entries.length,
    topPairs
  }
}

export function assembleFuguTeam({
  role = 'implement',
  implementerAgent = null,
  roster = [],
  policy = {},
  repo = null,
  recentVendors = [],
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH
} = {}) {
  const isWriteRole = ['implement', 'architect', 'debug'].includes(String(role || '').toLowerCase())
  if (!isWriteRole) {
    return { needed: false, crossVendorSatisfied: true, reviewer: null, honestyNote: '' }
  }
  const implVendor = String(implementerAgent?.vendor || '').trim().toLowerCase()
  const usableReviewers = (roster || [])
    .filter((a) => a && a.available && !a.depleted && !a.cloudOnly)
    .filter((a) => !implVendor || String(a.vendor || '').trim().toLowerCase() !== implVendor)

  if (usableReviewers.length === 0) {
    return {
      needed: true,
      crossVendorSatisfied: false,
      reviewer: null,
      honestyNote: '未能做到 generation ≠ review（当前仅有单一可用未触红线厂商，未编造虚拟审阅者）'
    }
  }

  // Prefer pinned review role binding (if cross-vendor) -> pair-experience flywheel -> FuguNano trusted -> quota/diversity-aware reviewer
  const pinnedReviewId = policy?.roleBindings?.review
  let chosen =
    pinnedReviewId && pinnedReviewId !== 'auto'
      ? usableReviewers.find((a) => a.id === pinnedReviewId) || null
      : null
  let pairAuthority = chosen ? 'role-binding' : 'prior-exploration'
  let pairScore = null

  const pairEntries = loadPairExperience({ pairLedgerPath, limit: MAX_PAIR_LEDGER_ENTRIES })
  const pairStats = implementerAgent?.id
    ? summarizePairExperience(pairEntries, { implementAgent: implementerAgent.id, repo })
    : []
  const pairByRev = new Map(pairStats.map((s) => [String(s.reviewAgent || '').toLowerCase(), s]))

  const reviewRec = recommendForRole({
    role: 'review',
    repo,
    roster: usableReviewers,
    ledgerPath,
    playbookPath
  })
  if (!chosen && pairStats.length > 0) {
    // Score every usable cross-vendor reviewer with pair-level posterior utility + exploration bonus
    const recentWin = Array.isArray(recentVendors) ? recentVendors.slice(-6) : []
    const scoreWithPairs = (a) => {
      const pStat = pairByRev.get(String(a.id || '').toLowerCase())
      const prior = FUGUNANO_ROLE_PRIORS.review?.[a.id] || 4
      const quota = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
      const hits = recentWin.filter((v) => String(v || '').toLowerCase() === String(a.vendor || '').toLowerCase()).length
      const recBonus = reviewRec?.agentId === a.id ? 2 : 0
      // Unseen cross-vendor pairs get a small cold-start exploration bonus so strong new partners are discovered
      const pairTerm = pStat ? pStat.utilityScore * 1.4 : 8.6
      return pairTerm + prior * 0.4 + quota / 12 + recBonus - hits * 3
    }
    const rankedByPair = [...usableReviewers].sort((a, b) => scoreWithPairs(b) - scoreWithPairs(a))
    chosen = rankedByPair[0] || null
    if (chosen) {
      const st = pairByRev.get(String(chosen.id || '').toLowerCase())
      pairAuthority = st ? 'pair-experience-flywheel' : 'pair-exploration'
      pairScore = st ? st.posteriorMean : null
    }
  }
  if (!chosen && reviewRec?.status === 'trusted' && reviewRec?.agentId) {
    chosen = usableReviewers.find((a) => a.id === reviewRec.agentId) || null
    if (chosen) pairAuthority = 'fugu-trusted'
  }
  if (!chosen) {
    const recentWin = Array.isArray(recentVendors) ? recentVendors.slice(-6) : []
    const scoreRev = (a) => {
      const prior = FUGUNANO_ROLE_PRIORS.review?.[a.id] || 4
      const quota = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
      const hits = recentWin.filter((v) => String(v || '').toLowerCase() === String(a.vendor || '').toLowerCase()).length
      const recBonus = reviewRec?.agentId === a.id ? 3 : 0
      return prior + quota / 10 + recBonus - hits * 4
    }
    const ranked = [...usableReviewers].sort((a, b) => scoreRev(b) - scoreRev(a))
    chosen = ranked[0] || null
  }
  if (!chosen) {
    const prefOrder = Array.isArray(policy?.rolePreferences?.review) ? policy.rolePreferences.review : []
    chosen = [...usableReviewers].sort((a, b) => {
      const ra = Number(a.remainingPct ?? 65)
      const rb = Number(b.remainingPct ?? 65)
      const aHealthy = ra > 25 ? 1 : 0
      const bHealthy = rb > 25 ? 1 : 0
      if (aHealthy !== bHealthy) return bHealthy - aHealthy
      const pa = prefOrder.indexOf(a.id)
      const pb = prefOrder.indexOf(b.id)
      const rankA = pa === -1 ? 99 : pa
      const rankB = pb === -1 ? 99 : pb
      if (rankA !== rankB) return rankA - rankB
      return rb - ra
    })[0]
  }

  return {
    needed: true,
    crossVendorSatisfied: Boolean(chosen),
    pairAuthority,
    pairScore,
    reviewer: chosen
      ? {
          agentId: chosen.id,
          label: chosen.label,
          vendor: chosen.vendor,
          remainingPct: chosen.remainingPct ?? null,
          model: reviewRec?.agentId === chosen.id ? reviewRec.model || '' : '',
          effort: reviewRec?.agentId === chosen.id ? reviewRec.effort || 'high' : 'high',
          pairAuthority,
          pairScore,
          reason:
            pairAuthority === 'pair-experience-flywheel' && pairScore !== null
              ? `跨厂配对经验自迭代优选（后验效用 ${Math.round(pairScore * 100)}%）`
              : reviewRec?.agentId === chosen.id
                ? reviewRec.reason
                : '跨厂独立审阅（按经验探索与 CodexBar 余量）'
        }
      : null,
    honestyNote: chosen
      ? `已锁定跨厂审阅：${implementerAgent?.vendor || 'impl'} ≠ ${chosen.vendor}`
      : '未能做到 generation ≠ review'
  }
}

function buildHeuristicCandidates(entries) {
  const roles = ['research', 'architect', 'implement', 'review', 'debug']
  const candidates = []
  const insights = []
  for (const r of roles) {
    const ranked = summarizeComboStats(entries, { role: r })
    const best = ranked.find((x) => x.verifiedRuns > 0 || x.userOverrides > 0 || x.okRuns > 0)
    if (best) {
      // P1-2: Only genuine production `real_verified` passes AND real-only success rate count toward automatic trusted promotion.
      // Synthetic Warm-Start / Arena benchmark passes stay strictly `candidate` until verified in production!
      const realVerifiedHits = Number(best.realVerifiedRuns || 0)
      const realSuccessPct = Number(best.realSuccessPct || 0)
      const autoTrusted =
        realVerifiedHits >= AUTO_PROMOTE_MIN_VERIFIED && realSuccessPct >= AUTO_PROMOTE_MIN_SUCCESS_PCT
      candidates.push({
        id: makeRuleId(),
        scope: 'global',
        repo: '*',
        role: r,
        agentId: best.agentId,
        model: best.model || '',
        effort: best.effort || 'auto',
        context: best.context || 'auto',
        status: autoTrusted ? 'trusted' : 'candidate',
        supersededBy: null,
        source: 'stats',
        reason: best.reason,
        verifiedHits: realVerifiedHits,
        totalHits: best.runs,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        promotedAt: autoTrusted ? Date.now() : null,
        promotedBy: autoTrusted ? 'auto-verifier' : null
      })
      const comboLabel = [best.agentId, best.model, best.effort].filter(Boolean).join(' / ')
      insights.push(`${r} 角色候选 ${comboLabel}（${best.reason}）`)
    }
  }
  return {
    engine: 'heuristic',
    sampleCount: entries.length,
    insights: insights.slice(0, 5),
    candidates
  }
}

function parseLocalQwenCandidates(rawText, allowedAgentIds, statsByRoleAgent) {
  const txt = String(rawText || '').trim()
  const first = txt.indexOf('{')
  const last = txt.lastIndexOf('}')
  if (first < 0 || last <= first) return null
  try {
    const obj = JSON.parse(txt.slice(first, last + 1))
    if (!obj || typeof obj !== 'object') return null
    const insights = Array.isArray(obj.insights)
      ? obj.insights.map((x) => cleanToken(x, 120)).filter(Boolean).slice(0, 5)
      : []
    const candidates = []
    const recMap = obj.recommendations && typeof obj.recommendations === 'object' ? obj.recommendations : {}
    for (const role of ['research', 'architect', 'implement', 'review', 'debug']) {
      const rec = recMap[role]
      if (!rec || typeof rec !== 'object') continue
      const agentId = cleanToken(rec.agentId, 48)
      if (!agentId || (allowedAgentIds.size > 0 && !allowedAgentIds.has(agentId))) continue
      const recModel = cleanToken(rec.model, 96)
      // P1-2: Match stats strictly by `(role, agentId, model)` so an unverified model can never inherit another model's production evidence!
      const stat = statsByRoleAgent.get(`${role}|${agentId}|${recModel}`) || null
      const scope = rec.repo && rec.repo !== '*' ? 'project' : 'global'
      const repo = scope === 'project' ? cleanToken(rec.repo, 64) : '*'
      const verifiedHits = Number(stat?.realVerifiedRuns || 0)
      const realSuccessPct = Number(stat?.realSuccessPct || 0)
      const totalHits = stat?.runs || 1
      const autoTrusted =
        Boolean(stat) &&
        verifiedHits >= AUTO_PROMOTE_MIN_VERIFIED &&
        realSuccessPct >= AUTO_PROMOTE_MIN_SUCCESS_PCT
      candidates.push({
        id: makeRuleId(),
        scope,
        repo,
        role,
        agentId,
        model: recModel,
        effort: cleanToken(rec.effort || 'auto', 16).toLowerCase() || 'auto',
        context: cleanToken(rec.context || 'auto', 24).toLowerCase() || 'auto',
        // FuguNano hard rule: newly distilled rules start as `candidate` unless auto-verified >= 3x!
        status: autoTrusted ? 'trusted' : 'candidate',
        supersededBy: null,
        source: 'qwen-distill',
        reason: cleanToken(rec.reason || stat?.reason || '本地 Qwen 归纳候选', 96),
        verifiedHits,
        totalHits,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        promotedAt: autoTrusted ? Date.now() : null,
        promotedBy: autoTrusted ? 'auto-verifier' : null
      })
    }
    if (insights.length === 0 && candidates.length === 0) return null
    return { insights, candidates }
  } catch {
    return null
  }
}

function mergeRulesWithPromotionPipeline(existingRules = [], incomingCandidates = []) {
  // Preserve all existing trusted/superseded/rejected rules; replace only stale non-trusted candidates of the same (scope, repo, role, agentId)
  const kept = existingRules.filter((r) => r && r.status !== 'candidate')
  const now = Date.now()

  for (const cand of incomingCandidates) {
    // Skip if already identically trusted or rejected
    const duplicateTrusted = kept.find(
      (r) =>
        r.status === 'trusted' &&
        r.role === cand.role &&
        r.scope === cand.scope &&
        r.repo === cand.repo &&
        r.agentId === cand.agentId &&
        (r.model || '') === (cand.model || '') &&
        (r.effort || 'auto') === (cand.effort || 'auto')
    )
    if (duplicateTrusted) {
      duplicateTrusted.verifiedHits = Math.max(duplicateTrusted.verifiedHits || 0, cand.verifiedHits || 0)
      duplicateTrusted.totalHits = Math.max(duplicateTrusted.totalHits || 0, cand.totalHits || 0)
      duplicateTrusted.updatedAt = now
      continue
    }
    const rejectedSame = kept.find(
      (r) =>
        r.status === 'rejected' &&
        r.role === cand.role &&
        r.agentId === cand.agentId &&
        (r.model || '') === (cand.model || '')
    )
    if (rejectedSame) continue

    // Never silently overwrite a human-promoted trusted rule; keep distilled alternative as candidate for human review
    if (cand.status === 'trusted') {
      const hasHumanTrusted = kept.some(
        (r) =>
          r.status === 'trusted' &&
          r.promotedBy === 'human' &&
          r.role === cand.role &&
          r.scope === cand.scope &&
          r.repo === cand.repo
      )
      if (hasHumanTrusted) {
        cand.status = 'candidate'
        cand.promotedBy = null
        cand.promotedAt = null
      } else {
        for (const r of kept) {
          if (r.status === 'trusted' && r.role === cand.role && r.scope === cand.scope && r.repo === cand.repo) {
            r.status = 'superseded'
            r.supersededBy = cand.id
            r.updatedAt = now
          }
        }
      }
    }
    kept.push(cand)
  }

  if (kept.length <= 40) return kept
  const keepSet = new Set(kept.filter((r) => r.status === 'trusted'))
  const candidates = kept.filter((r) => r.status === 'candidate')
  const archived = kept.filter((r) => r.status !== 'trusted' && r.status !== 'candidate')
  const remForCandidates = Math.max(0, 40 - keepSet.size)
  if (remForCandidates > 0) {
    for (const r of candidates.slice(-remForCandidates)) keepSet.add(r)
  }
  const remForArchived = Math.max(0, 40 - keepSet.size)
  if (remForArchived > 0) {
    for (const r of archived.slice(-remForArchived)) keepSet.add(r)
  }
  return kept.filter((r) => keepSet.has(r))
}

/**
 * Distill Evidence Packets into FuguNano `candidate` rules via the unified model pipeline
 * (default: local flagship `gemma4:26b` -> `qwen4:35b-a3b` -> deterministic stats; optional
 * legacy `qwen35bUrl` override or explicit `cloudAssist`).
 * Preserves existing `trusted` rules — never silently overwrites human-promoted rules!
 */
export async function distillRoutingPlaybookWithLocalQwen({
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  qwen35bUrl = DEFAULT_LOCAL_QWEN_35B_URL,
  ollamaUrl = DEFAULT_LOCAL_OLLAMA_URL,
  ollamaModel = null,
  cloudAssist = false,
  timeoutMs = 15_000,
  fetchImpl = globalThis.fetch
} = {}) {
  const entries = loadRoutingExperience({ ledgerPath, limit: 300 })
  const existing = loadRoutingPlaybook({ playbookPath })
  const existingRules = existing?.rules || []
  const heuristic = buildHeuristicCandidates(entries)

  if (entries.length === 0) {
    const saved = saveRoutingPlaybook(
      {
        engine: 'heuristic',
        sampleCount: 0,
        insights: ['尚无 Evidence Packet：完成带验证的派发或在派前确认卡微调后，将进入 FuguNano 候选→晋升管线。'],
        rules: existingRules
      },
      { playbookPath }
    )
    return { ok: true, engine: 'heuristic', sampleCount: 0, playbook: saved }
  }

  const topStats = summarizeComboStats(entries).slice(0, 18)
  const allowedAgentIds = new Set(topStats.map((s) => s.agentId))
  const statsByRoleAgent = new Map()
  for (const s of topStats) {
    const k = `${s.role}|${s.agentId}|${s.model || ''}`
    if (!statsByRoleAgent.has(k)) statsByRoleAgent.set(k, s)
  }

  const prompt = [
    '你是 FuguNano 本地编排复盘引擎。基于以下经过时间衰减的验证器后验统计（Evidence Packets），提炼候选编排规则（candidate）。',
    '要求：',
    '1. 严格只输出一个 JSON 对象：{"insights":["中文洞察1","中文洞察2"],"recommendations":{"implement":{"agentId":"...","model":"...","effort":"...","context":"...","reason":"简短中文依据"}}}。',
    '2. 严禁编造统计中不存在的 agentId；优先看 verifiedRuns（真实过测/过审阅）和 userOverrides，其次看 decayPct。',
    '3. unverifiedRuns 仅代表进程退出码 0，权重低于 verifiedRuns；failovers 高的组合需降权。',
    '4. insights 最多 4 条，每条不超过 45 个汉字。',
    '',
    'Verifier-Aware 历史统计 JSON：',
    JSON.stringify(
      topStats.map((s) => ({
        role: s.role,
        agentId: s.agentId,
        model: s.model,
        effort: s.effort,
        context: s.context,
        runs: s.runs,
        verifiedRuns: s.verifiedRuns,
        unverifiedRuns: s.unverifiedRuns,
        failRuns: s.failRuns,
        userOverrides: s.userOverrides,
        failovers: s.failovers,
        decayPct: s.decayPct,
        avgSec: s.avgSec
      }))
    )
  ].join('\n')

  const callJson = async (url, body) => {
    if (typeof fetchImpl !== 'function') return null
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    timer.unref?.()
    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal
      })
      if (!resp.ok) return null
      return await resp.json()
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  let distilled = null
  let engine = 'heuristic'

  if (qwen35bUrl) {
    const res35b = await callJson(qwen35bUrl, {
      model: 'qwen4-35b',
      temperature: 0.2,
      max_tokens: 750,
      chat_template_kwargs: { enable_thinking: false },
      messages: [{ role: 'user', content: prompt }]
    })
    const txt35b = res35b?.choices?.[0]?.message?.content || ''
    if (txt35b) {
      distilled = parseLocalQwenCandidates(txt35b, allowedAgentIds, statsByRoleAgent)
      if (distilled) engine = 'qwen4-35b'
    }
  }

  if (!distilled) {
    const basePipeline = resolveModelPipeline()
    const explicitBase = ollamaUrl && ollamaUrl !== DEFAULT_LOCAL_OLLAMA_URL
      ? String(ollamaUrl).replace(/\/api\/chat$/, '')
      : basePipeline.local.baseUrl
    const pipeline = {
      ...basePipeline,
      local: { ...basePipeline.local, baseUrl: explicitBase, chatUrl: ollamaUrl || basePipeline.local.chatUrl }
    }
    const localModels = ollamaModel
      ? [ollamaModel]
      : (pipeline.local.models?.length ? pipeline.local.models : [...DEFAULT_PIPELINE_LOCAL_MODELS])
    const run = await runPipelineTextJson({
      messages: [{ role: 'user', content: prompt }],
      pipeline,
      localModels,
      localOnly: !cloudAssist,
      cloudAssist,
      redactFn: cloudAssist ? (s) => String(s || '') : null,
      temperature: 0.2,
      maxTokens: 750,
      localTimeoutMs: timeoutMs,
      fetchImpl
    })
    if (run.ok && run.parsed) {
      distilled = parseLocalQwenCandidates(JSON.stringify(run.parsed), allowedAgentIds, statsByRoleAgent)
      if (distilled) engine = run.engine
    }
  }

  const mergedRules = mergeRulesWithPromotionPipeline(
    existingRules,
    distilled?.candidates?.length > 0 ? distilled.candidates : heuristic.candidates
  )
  const finalPlaybook = saveRoutingPlaybook(
    {
      engine,
      sampleCount: entries.length,
      insights: distilled?.insights?.length > 0 ? distilled.insights : heuristic.insights,
      rules: mergedRules
    },
    { playbookPath }
  )

  return { ok: true, engine, sampleCount: entries.length, playbook: finalPlaybook }
}

export function getRoutingExperienceSnapshot({
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH
} = {}) {
  const entries = loadRoutingExperience({ ledgerPath, limit: 300 })
  const playbook = loadRoutingPlaybook({ playbookPath })
  const topCombos = summarizeComboStats(entries).slice(0, 8)
  const verifiedCount = entries.filter((e) => e.verifierStatus === 'verified_pass').length
  const verifiedTrainableCount = entries.filter((e) =>
    ['verified_pass', 'repaired_pass', 'fail'].includes(e.verifierStatus)
  ).length
  const trustedRules = (playbook?.rules || []).filter((r) => r.status === 'trusted')
  const candidateRules = (playbook?.rules || []).filter((r) => r.status === 'candidate')
  const memfwSyncedCount = trustedRules.filter((r) => Boolean(r.memfwId)).length
  const shadowTelemetry = computeShadowTelemetry(entries)
  return {
    sampleCount: entries.length,
    verifiedCount,
    verifiedTrainableCount,
    trustedCount: trustedRules.length,
    candidateCount: candidateRules.length,
    memfwSyncedCount,
    shadowTelemetry,
    playbook,
    topCombos
  }
}

