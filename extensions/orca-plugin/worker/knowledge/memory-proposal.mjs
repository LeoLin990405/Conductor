/**
 * memory-proposal.mjs — Real-Time In-Chat `memfw` Write Confirmation Engine (v9.8).
 *
 * Design Invariant (Fail-Closed Human-in-the-Loop):
 *   Super-Agent NEVER writes directly into the persistent `memfw` vault without explicit
 *   human selection and confirmation in chat.
 *
 * Lifecycle:
 *   1. Stage / Propose:
 *      - From `sa-mem propose` (`$SA_SCRATCH_DIR/memfw-proposals.jsonl`),
 *      - From Freehand Brain `reply.memoryProposals`,
 *      - Or on-demand when the user clicks "存入 memfw" / invokes `/remember`.
 *   2. Pre-Check (read-only):
 *      - Runs `bridge.recall` to find top similar existing memories for comparison,
 *      - Runs Gate 4 (`evaluateMemoryGate`) when enabled,
 *      - Labels each candidate with `recommendedAction` (`add` | `supersede` | `skip`) and
 *        defaults `selected: recommendedAction !== 'skip'`.
 *   3. Human Confirm (`commitMemoryProposal`):
 *      - Commits ONLY the user-selected & edited items via `bridge.add` or `bridge.supersede`.
 *      - Returns per-item receipts (`id`, `supersededMemoryId`, `error`) so the UI renders
 *        an auditable confirmation receipt with 1-click undo (`memfw delete`) for newly added items.
 */

import crypto from 'node:crypto'

import {
  DEFAULT_HARNESS_PROFILES_DIR,
  deriveProjectDomainKey
} from './harness-profile.mjs'
import {
  sanitizeFindingsForAudit,
  sanitizeSecurityAuditEvent
} from './security-guard.mjs'
import { DEFAULT_SKILL_HUB_DIR } from './skill-hub.mjs'
import { peerReviewMemoryProposalBundle } from './memory-peer-review.mjs'
import {
  MAX_PROPOSAL_ITEMS,
  PROPOSAL_ALLOWED_DESTINATIONS,
  PROPOSAL_ALLOWED_PRIVACY,
  PROPOSAL_ALLOWED_TYPES,
  STAGED_PROPOSALS_FILENAME,
  appendStagedMemoryProposal,
  commitMemoryProposal,
  drainStagedMemoryProposals,
  executeUndoMemoryProposalItem,
  maxTaintSeverity,
  normalizeRawMemoryProposals,
  slugifySkillName
} from './memory-proposal-store.mjs'

export {
  PROPOSAL_ALLOWED_DESTINATIONS,
  PROPOSAL_ALLOWED_PRIVACY,
  PROPOSAL_ALLOWED_TYPES,
  STAGED_PROPOSALS_FILENAME,
  appendStagedMemoryProposal,
  commitMemoryProposal,
  drainStagedMemoryProposals,
  normalizeRawMemoryProposals
}

/**
 * Deterministic fallback extractor for when the Brain writes a Markdown
 * "建议沉淀 / 建议写入 memfw / 待确认记忆" section inside `reply.content`
 * instead of populating the JSON `reply.memoryProposals` array.
 * Ensures the user ALWAYS receives an interactive `MemoryProposalCard` to select & confirm.
 */
export function extractMarkdownSuggestedMemoryProposals(content = '', { worktreeName = '' } = {}) {
  const text = String(content || '').trim()
  if (!text) return []
  const lines = text.split(/\r?\n/)
  const headerRe =
    /^(?:#{1,4}\s*|\*{2})?(?:\d+\s*[.、)\]]\s*)?(?:建议沉淀|建议写入\s*memfw|可沉淀记忆|待沉淀记忆|值得沉淀|长期记忆建议|建议记住|记忆沉淀建议)(?:[（(][^）)\n]{0,24}[）)])?[:：\s*]*(?:\*{2})?$/i
  const nextHeadingRe = /^#{1,4}\s+\S/
  const bulletRe = /^\s*(?:[-*•]|(?:\d+[.)]))\s+(.+)$/

  const items = []
  let inSection = false
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    if (!inSection) {
      if (headerRe.test(trimmed)) {
        inSection = true
      }
      continue
    }
    if (nextHeadingRe.test(trimmed)) {
      if (headerRe.test(trimmed)) continue
      break
    }
    if (!trimmed) continue
    const bm = rawLine.match(bulletRe)
    if (!bm) continue
    let body = String(bm[1] || '').trim()
    // Merge indented continuation lines belonging to this bullet
    while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !bulletRe.test(lines[i + 1]) && !nextHeadingRe.test(lines[i + 1].trim())) {
      i += 1
      body = `${body} ${lines[i].trim()}`.trim()
    }
    body = body.replace(/\*{2}([^*]+)\*{2}/g, '$1').trim()
    if (body.length < 10) continue
    // Split optional "Title：detail" or "Title: detail"
    const sepMatch = body.match(/^([^：:]{2,42})[：:]\s*(.+)$/)
    const title = sepMatch
      ? sepMatch[1].replace(/[`*]/g, '').trim().slice(0, 64)
      : body.replace(/[`*]/g, '').slice(0, 48).trim()
    const cleanBody = body.slice(0, 800)
    const lower = cleanBody.toLowerCase()
    const type = /(?:坑|红点|漏掉|误判|失败|自伤|遗留|避免|禁止|不要|bug|pitfall|flake|trap)/i.test(lower)
      ? 'pitfall'
      : /(?:偏好|习惯|风格|默认|规则|不要弹|prefer|always)/i.test(lower)
        ? 'preference'
        : /(?:决定|拍板|选型|采用|架构|decision)/i.test(lower)
          ? 'decision'
          : 'fact'
    const repoTag = String(worktreeName || '')
      .split(/[·/\s]+/)[0]
      ?.trim()
      .toLowerCase()
    items.push({
      title,
      body: cleanBody,
      type,
      tags: repoTag ? [repoTag, 'auto-extracted'] : ['auto-extracted'],
      reason: '从终局回复「建议沉淀」小节自动提取，供勾选择优写入 memfw',
      destination: 'memfw',
      source: 'markdown_suggested_section'
    })
    if (items.length >= MAX_PROPOSAL_ITEMS) break
  }
  return items
}

/**
 * Deterministic instant extractor for on-demand "存入 memfw" on an assistant message.
 * Splits structured markdown sections (## / ### headings) into up to 3 atomic memory drafts,
 * falling back to a single clean summary draft when the message has no multi-section headings.
 */
export function extractMemoryProposalsFromMessage({ content = '', worktreeName = '', maxItems = 3 } = {}) {
  const text = String(content || '').trim()
  if (!text) return []
  const prefix = worktreeName ? `[${String(worktreeName).split('·')[0].trim()}] ` : ''

  // Try splitting by H2/H3 markdown headings when there are 2+ meaningful sections
  const sections = []
  const lines = text.split(/\r?\n/)
  let currentTitle = ''
  let currentBuf = []

  const flush = () => {
    const body = currentBuf.join('\n').trim()
    if (currentTitle && body.length >= 24) {
      sections.push({ title: currentTitle, body })
    }
    currentTitle = ''
    currentBuf = []
  }

  for (const line of lines) {
    const m = line.match(/^#{2,3}\s+(.+?)\s*$/)
    if (m) {
      flush()
      currentTitle = m[1].replace(/[*`[\]]/g, '').trim()
    } else {
      currentBuf.push(line)
    }
  }
  flush()

  const inferType = (t, b) => {
    const titleStr = String(t || '')
    const combined = `${titleStr}\n${b}`
    if (/踩坑|故障|报错|根因|bug|fix|失败|陷阱|warning|坑/i.test(combined)) return 'pitfall'
    if (/待确认|待定|开放问题|未验证|open question/i.test(combined)) return 'open-question'
    if (/决定|决策|选型|架构|方案/i.test(titleStr)) return 'decision'
    if (/偏好|规范|风格|禁止|严禁|规则|约定/i.test(combined)) return 'preference'
    return 'decision'
  }

  if (sections.length >= 2) {
    const picked = sections.slice(0, Math.max(1, Math.min(MAX_PROPOSAL_ITEMS, maxItems))).map((sec) => ({
      title: `${prefix}${sec.title}`.slice(0, 110),
      body: sec.body.slice(0, 2400),
      type: inferType(sec.title, sec.body),
      privacy: '',
      reason: '从回复分节自动提炼，待确认写入',
      source: 'user_click'
    }))
    const normalized = normalizeRawMemoryProposals(picked, { defaultSource: 'user_click' })
    if (normalized.length > 0) return normalized
  }

  const firstNonEmpty =
    lines
      .find((l) => l.trim() && !/^[-=]{3,}$/.test(l.trim()))
      ?.replace(/^#+\s*/, '')
      .replace(/^[-*•\d.)\s]+/, '')
      .replace(/[*`]/g, '')
      .trim() || 'Super-Agent 结论'

  return normalizeRawMemoryProposals(
    [
      {
        title: `${prefix}${firstNonEmpty}`.slice(0, 110),
        body: text.slice(0, 3600),
        type: inferType(firstNonEmpty, text),
        privacy: '',
        reason: '从本轮回复提炼，确认后写入 memfw',
        source: 'user_click'
      }
    ],
    { defaultSource: 'user_click' }
  )
}

/**
 * Build a pre-checked `MemoryProposalPayload` ready to render as an inline confirmation card.
 * Read-only: NEVER writes to `memfw`!
 */
export async function buildMemoryProposalBundle({
  rawItems = [],
  source = 'agent_propose',
  vaultRoot = '',
  bridge = null,
  memoryGateEvaluator = null,
  memoryGateMode = 'off',
  policy = {},
  fetchImpl = globalThis.fetch
} = {}) {
  const normalized = normalizeRawMemoryProposals(rawItems, { defaultSource: source })
  if (normalized.length === 0) return null

  const bundleId = `mp_${crypto.randomBytes(5).toString('hex')}`
  const enrichedItems = []
  const securityAuditEvents = []
  for (const item of normalized) {
    const isMemfwDest = (item.destination || 'memfw') === 'memfw'
    let similarMemories = []
    if (isMemfwDest && typeof bridge?.recall === 'function') {
      try {
        const recalled = await bridge.recall({
          query: `${item.title} ${item.body.slice(0, 160)}`.trim(),
          vaultRoot,
          limit: 3,
          hydrateTop: 2
        })
        if (Array.isArray(recalled?.memories)) {
          similarMemories = recalled.memories.slice(0, 3).map((m) => ({
            id: String(m.id || ''),
            title: String(m.title || '').slice(0, 100),
            excerpt: String(m.excerpt || m.body || '').replace(/\s+/g, ' ').trim().slice(0, 180)
          }))
        }
      } catch {
        // strict fail-open on recall
      }
    }

    let memoryGate = null
    if (isMemfwDest && memoryGateMode && memoryGateMode !== 'off' && typeof memoryGateEvaluator === 'function') {
      try {
        memoryGate = await memoryGateEvaluator({
          mode: memoryGateMode,
          policy,
          existingMemories: similarMemories,
          candidateFact: `${item.title}\n${item.body}`,
          fetchImpl
        })
      } catch (err) {
        memoryGate = {
          status: 'ERROR',
          mode: memoryGateMode,
          worthSavingProb: null,
          action: null,
          actionProb: null,
          suggestedTargetId: null,
          shouldSkip: false,
          shouldSupersede: false,
          error: String(err?.message || err),
          latencyMs: 0
        }
      }
    }

    let recommendedAction = 'add'
    let suggestedTargetId = null
    let suggestedTargetTitle = null

    if (memoryGate?.shouldSkip || memoryGate?.action === 'skip_duplicate' || memoryGate?.action === 'skip_low_value') {
      recommendedAction = 'skip'
    } else if (memoryGate?.shouldSupersede && memoryGate.suggestedTargetId) {
      recommendedAction = 'supersede'
      suggestedTargetId = String(memoryGate.suggestedTargetId)
      suggestedTargetTitle = similarMemories.find((m) => m.id === suggestedTargetId)?.title || null
    } else {
      // Lightweight lexical duplicate hint when MemoryGate is off
      const normTitle = item.title.toLowerCase().replace(/\s+/g, ' ').trim()
      const exactTitleHit = similarMemories.find(
        (m) => m.id && m.title.toLowerCase().replace(/\s+/g, ' ').trim() === normTitle
      )
      if (exactTitleHit) {
        recommendedAction = 'supersede'
        suggestedTargetId = exactTitleHit.id
        suggestedTargetTitle = exactTitleHit.title
      }
    }

    const isTainted = Boolean(item.tainted)
    if (isTainted) {
      const sanitizedEv = sanitizeSecurityAuditEvent({
        type: 'security.memory_tainted',
        timestamp: new Date().toISOString(),
        phase: 'stage',
        proposalId: bundleId,
        itemId: item.id,
        destination: item.destination || 'memfw',
        source: item.source || source,
        verdict: 'TAINTED',
        taintSeverity: item.taintSeverity || 'high',
        findings: item.taintFindings || [],
        blocked: false,
        attemptedAutoCommit: false,
        autoCommitted: false,
        bypassed: false,
        committed: false
      })
      if (sanitizedEv) securityAuditEvents.push(sanitizedEv)
    }

    enrichedItems.push({
      ...item,
      recommendedAction,
      action: recommendedAction === 'supersede' && suggestedTargetId ? 'supersede' : 'add',
      selected: isTainted ? false : recommendedAction !== 'skip',
      tainted: isTainted,
      taintSeverity: item.taintSeverity || 'none',
      taintReasons: Array.isArray(item.taintReasons) ? item.taintReasons : [],
      requiresUserConfirm: isTainted ? true : Boolean(item.requiresUserConfirm),
      suggestedTargetId,
      suggestedTargetTitle,
      similarMemories: similarMemories.slice(0, 2),
      memoryGate: memoryGate && memoryGate.status !== 'SKIPPED'
        ? {
            status: memoryGate.status,
            mode: memoryGate.mode,
            worthSavingProb: memoryGate.worthSavingProb ?? null,
            action: memoryGate.action || null,
            actionProb: memoryGate.actionProb ?? null,
            suggestedTargetId: memoryGate.suggestedTargetId || null
          }
        : null
    })
  }

  return {
    id: bundleId,
    status: 'pending',
    source,
    createdAt: Date.now(),
    resolvedAt: null,
    vaultRoot: vaultRoot || null,
    hasTaintedItems: securityAuditEvents.length > 0,
    securityAuditEvents,
    items: enrichedItems,
    results: []
  }
}

/**
 * Trajectory-Driven Auto-Evolution Detector (v9.9 — Harness² closed-loop feedback).
 * Inspects real completed turn telemetry (worker error->recovery, Gate 3 grounding revision,
 * or decisive `/probe` winner) and yields at most 2 strictly evidence-backed proposals for
 * human confirmation in chat (NEVER auto-mutates memfw, Skill Hub, or Harness Profile).
 */
export function detectTrajectoryEvolutionProposals({
  assistantMsg = null,
  worktreeInfo = null,
  userText = '',
  probeComparison = null
} = {}) {
  const proposals = []
  const domain = deriveProjectDomainKey({
    worktreeName: worktreeInfo?.displayName || assistantMsg?.worktreeName || '',
    worktreePath: worktreeInfo?.path || assistantMsg?.worktreePath || ''
  })

  const delegations = Array.isArray(assistantMsg?.delegations) ? assistantMsg.delegations : []
  const failedWorker = delegations.find((d) => d?.role === 'worker' && d.status === 'error' && String(d.error || '').trim())
  const recoveredWorker = failedWorker
    ? delegations.slice(delegations.indexOf(failedWorker) + 1).find((d) => d?.role === 'worker' && d.status === 'done')
    : null

  if (failedWorker && recoveredWorker) {
    const errPreview = String(failedWorker.error || '').replace(/\s+/g, ' ').trim().slice(0, 180)
    const recLabel = String(recoveredWorker.agentLabel || recoveredWorker.agentId || 'Worker')
    proposals.push({
      destination: 'skill',
      title: `故障恢复经验：${String(failedWorker.title || 'Worker 失败自愈').slice(0, 48)}`,
      body: `当「${failedWorker.title || '任务'}」遇到错误时，改由 ${recLabel} 执行并验证通过；后续同类任务应提前规避该失败条件。`,
      type: 'pitfall',
      cue: `Worker "${failedWorker.title || failedWorker.agentId}" failed with: ${errPreview.slice(0, 120)}`,
      evidence: `Failed (${failedWorker.agentLabel || failedWorker.agentId}): ${errPreview} -> Recovered (${recLabel}, ${Math.round(Number(recoveredWorker.elapsedMs || 0) / 1000)}s)`,
      skillName: slugifySkillName(failedWorker.title || 'worker-recovery', 'recovery'),
      domain,
      reason: '从本轮真实失败→恢复轨迹自动提炼（含实证）',
      source: 'trajectory_evolution'
    })
  }

  if (probeComparison && probeComparison.winner && probeComparison.winner !== 'tie' && Number(probeComparison.confidence || 0) >= 0.7 && domain) {
    const winP = probeComparison.winner === 'A' ? probeComparison.probeA : probeComparison.probeB
    const loseP = probeComparison.winner === 'A' ? probeComparison.probeB : probeComparison.probeA
    proposals.push({
      destination: 'harness',
      title: `项目策略进化：优先采用 ${winP?.agentLabel || `Probe ${probeComparison.winner}`}`,
      body: `同类任务优先参考 Probe ${probeComparison.winner}（${winP?.agentLabel || '胜出策略'}）路径：${probeComparison.reason || '对比验证表现更优'}`,
      type: 'decision',
      cue: String(userText || '').slice(0, 140),
      evidence: `Probe ${probeComparison.winner} (${winP?.score}) beat peer (${loseP?.score}) via ${probeComparison.scorer} (conf=${probeComparison.confidence})`,
      domain,
      reason: '由 /probe 双探针对比评估自动提议，确认后写入本项目 Harness Profile（可一键回滚）',
      source: 'trajectory_evolution'
    })
  }

  const hasActiveAsyncDispatch = delegations.some((d) => d?.status === 'working' && d?.async)
  const hasRealFailure = delegations.some((d) => d?.status === 'error' || d?.exitCode > 0)
  if (
    proposals.length < 2 &&
    domain &&
    assistantMsg?.groundingCheck &&
    !hasActiveAsyncDispatch &&
    (assistantMsg.groundingCheck.revised ||
      (assistantMsg.groundingCheck.status === 'FAIL' &&
        (assistantMsg.groundingCheck.mode === 'enforce' || hasRealFailure)))
  ) {
    const gc = assistantMsg.groundingCheck
    proposals.push({
      destination: 'harness',
      title: `汇报核实约束：严格对齐执行证据`,
      body: `本项目的最终总结必须逐条对照实际 Worker 退出码与单测输出，禁止在未验证时宣称通过或已完成。`,
      type: 'preference',
      cue: `Gate 3 grounding check flagged ${gc.status}`,
      evidence: `Gate 3 grounding status=${gc.status}, prob=${gc.groundedProb ?? 'n/a'}, mode=${gc.mode}, revised=${Boolean(gc.revised)}`,
      domain,
      reason: '由 Gate 3 汇报核实告警自动提议，确认后写入本项目 Harness Profile',
      source: 'trajectory_evolution'
    })
  }

  return proposals.slice(0, 2)
}

/**
 * Modular thread-level handlers for `supervisor-chat.mjs` (keeps orchestrator lean & decoupled).
 */
export function createMemoryProposalHandlers({
  getThreads,
  getSnapshot,
  persistAndNotify,
  recordThreadEvent,
  getPolicy,
  resolvePolicyForWorktree,
  sanitizeDecisionHarnessConfig,
  evaluateMemoryGate,
  bridge,
  memfwVaultRoot,
  skillHubDir = DEFAULT_SKILL_HUB_DIR,
  harnessProfilesDir = DEFAULT_HARNESS_PROFILES_DIR,
  fetchImpl,
  invalidateMemfwHealth
}) {
  const findThread = (threadId) => {
    const list = getThreads()
    return (threadId ? list.find((t) => t.id === threadId) : null) || list[0]
  }
  const findTargetMsg = (th, msgId, proposalId) =>
    (msgId ? (th.messages || []).find((m) => m.id === msgId) : null) ||
    (proposalId ? (th.messages || []).find((m) => m.memoryProposal?.id === proposalId) : null)

  // Per-proposal in-flight serialization queue prevents concurrent confirmations from duplicating writes
  const proposalConfirmLocks = new Map()
  const withProposalConfirmLock = async (lockKey, fn) => {
    const prev = proposalConfirmLocks.get(lockKey) || Promise.resolve()
    let releaseCurrent
    const current = new Promise((resolve) => {
      releaseCurrent = resolve
    })
    const tail = prev.catch(() => {}).then(() => current)
    proposalConfirmLocks.set(lockKey, tail)
    try {
      await prev.catch(() => {})
      return await fn()
    } finally {
      releaseCurrent()
      if (proposalConfirmLocks.get(lockKey) === tail) {
        proposalConfirmLocks.delete(lockKey)
      }
    }
  }

  async function attachTurnMemoryProposals({
    thread,
    assistantMsg,
    worktreeInfo,
    scratchDir,
    brainProposals,
    replyContent = '',
    userText = '',
    probeComparison = null,
    harnessCfg,
    policy
  }) {
    try {
      const stagedFromCli = drainStagedMemoryProposals(scratchDir)
      const fromBrain = Array.isArray(brainProposals) ? brainProposals : []
      const effectiveReplyText = String(replyContent || assistantMsg?.content || '')
      const fromMarkdownSuggested =
        stagedFromCli.length === 0 && fromBrain.length === 0 && effectiveReplyText
          ? extractMarkdownSuggestedMemoryProposals(effectiveReplyText, {
              worktreeName: worktreeInfo?.displayName || thread?.worktreeName || ''
            })
          : []
      const autoEvo = detectTrajectoryEvolutionProposals({ assistantMsg, worktreeInfo, userText, probeComparison })
      const combined = [...stagedFromCli, ...fromBrain, ...fromMarkdownSuggested, ...autoEvo]
      if (combined.length === 0) return null
      const source =
        stagedFromCli.length > 0
          ? 'agent_propose'
          : fromBrain.length > 0
            ? 'brain_reply'
            : fromMarkdownSuggested.length > 0
              ? 'brain_markdown_suggested'
              : 'trajectory_evolution'
      const bundle = await buildMemoryProposalBundle({
        rawItems: combined,
        source,
        vaultRoot: memfwVaultRoot,
        bridge,
        memoryGateEvaluator: evaluateMemoryGate,
        memoryGateMode: harnessCfg?.memoryGate || 'off',
        policy,
        fetchImpl
      })
      if (!bundle || bundle.items.length === 0) return null
      assistantMsg.memoryProposal = bundle
      recordThreadEvent(thread.id, {
        turnId: assistantMsg.id,
        worktreePath: worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'memory.proposal_staged',
        payload: {
          proposalId: bundle.id,
          source: bundle.source,
          itemCount: bundle.items.length,
          hasTaintedItems: Boolean(bundle.hasTaintedItems)
        }
      })
      for (const ev of bundle.securityAuditEvents || []) {
        const sanitized = sanitizeSecurityAuditEvent(ev)
        if (!sanitized) continue
        recordThreadEvent(thread.id, {
          turnId: assistantMsg.id,
          worktreePath: worktreeInfo?.path || null,
          worktreeName: worktreeInfo?.displayName || '',
          type: sanitized.type || 'security.memory_tainted',
          payload: sanitized
        })
      }

      // v13.0 Autonomous Dual-Gate Memory Peer Review:
      // When enabled (`autonomousDelivery !== false && memoryAutoCommitMode === 'peer_reviewed'`),
      // clean `memfw` proposals that pass deterministic quality/evidence + independent Gate 4 review
      // are auto-committed with full receipts & 1-click undo; tainted items are strictly blocked,
      // and `skill` / `harness` proposals remain deferred for explicit human confirmation.
      const shouldPeerAutoCommit =
        policy?.autonomousDelivery !== false &&
        String(policy?.memoryAutoCommitMode || '').trim().toLowerCase() === 'peer_reviewed'

      if (shouldPeerAutoCommit) {
        const delegations = Array.isArray(assistantMsg?.delegations) ? assistantMsg.delegations : []
        const turnEvidence = {
          workerCalls: delegations.filter((d) => d?.role === 'worker' || d?.role === 'fleet').length,
          changedFileCount: delegations.reduce(
            (acc, d) => acc + (Array.isArray(d?.changedFiles) ? d.changedFiles.length : Number(d?.changedFileCount || 0)),
            0
          ),
          verifiedPass: delegations.some((d) => d?.status === 'done' && Number(d?.exitCode ?? 0) === 0),
          reviewApproved: /\bAPPROVE(?:_WITH_NITS)?\b|复核通过|审查通过/i.test(effectiveReplyText),
          hasCommitHash: /\b[0-9a-f]{7,40}\b/.test(effectiveReplyText)
        }
        const reviewRes = await peerReviewMemoryProposalBundle({
          bundle,
          turnEvidence,
          memoryGateEvaluator: evaluateMemoryGate,
          policy,
          fetchImpl
        })
        for (const ev of reviewRes.securityAuditEvents || []) {
          const sanitized = sanitizeSecurityAuditEvent(ev)
          if (!sanitized) continue
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo?.path || null,
            worktreeName: worktreeInfo?.displayName || '',
            type: sanitized.type || 'security.memory_tainted',
            payload: sanitized
          })
        }
        recordThreadEvent(thread.id, {
          turnId: assistantMsg.id,
          worktreePath: worktreeInfo?.path || null,
          worktreeName: worktreeInfo?.displayName || '',
          type: 'memory.proposal_peer_reviewed',
          payload: {
            proposalId: bundle.id,
            approvedCount: reviewRes.summary.approvedCount,
            rejectedCount: reviewRes.summary.rejectedCount,
            deferredCount: reviewRes.summary.deferredCount,
            taintedBlockedCount: reviewRes.summary.taintedBlockedCount
          }
        })

        let commitRes = null
        if (reviewRes.approvedItems.length > 0) {
          const defaultDomain = deriveProjectDomainKey({
            worktreeName: worktreeInfo?.displayName || thread?.worktreeName || '',
            worktreePath: worktreeInfo?.path || thread?.worktreePath || ''
          })
          commitRes = await commitMemoryProposal({
            proposal: bundle,
            selectedItems: reviewRes.approvedItems,
            bridge,
            vaultRoot: memfwVaultRoot,
            hubDir: skillHubDir,
            profilesDir: harnessProfilesDir,
            defaultDomain,
            autoCommit: true
          })
          for (const ev of commitRes.securityAuditEvents || []) {
            const sanitized = sanitizeSecurityAuditEvent(ev)
            if (!sanitized) continue
            recordThreadEvent(thread.id, {
              turnId: assistantMsg.id,
              worktreePath: worktreeInfo?.path || null,
              worktreeName: worktreeInfo?.displayName || '',
              type: sanitized.type || 'security.memory_tainted',
              payload: sanitized
            })
          }
          if (commitRes.writtenCount > 0) {
            invalidateMemfwHealth?.()
          }
        }

        const now = Date.now()
        const results = Array.isArray(commitRes?.results) ? commitRes.results : []
        const resultById = new Map(results.map((r) => [r.itemId, r]))
        const deferredIdSet = new Set(reviewRes.deferredItems.map((it) => it.id))
        const updatedItems = bundle.items.map((it) => {
          const row = resultById.get(it.id)
          if (row?.ok) {
            return {
              ...it,
              committed: true,
              committedMemoryId: row.id || null,
              committedAt: row.savedAt || now,
              selected: false
            }
          }
          if (deferredIdSet.has(it.id)) {
            return { ...it, selected: true, requiresUserConfirm: true }
          }
          return { ...it, selected: false }
        })

        const committedOk = results.filter((r) => r.ok && !r.undoneAt)
        const hasDeferred = reviewRes.deferredItems.length > 0
        const nextStatus = hasDeferred
          ? 'pending'
          : committedOk.length > 0
            ? 'committed'
            : 'dismissed'

        assistantMsg.memoryProposal = {
          ...bundle,
          status: nextStatus,
          resolvedAt: nextStatus === 'pending' ? null : now,
          autoCommitted: committedOk.length > 0,
          peerReview: {
            approvedCount: reviewRes.summary.approvedCount,
            rejectedCount: reviewRes.summary.rejectedCount,
            deferredCount: reviewRes.summary.deferredCount,
            taintedBlockedCount: reviewRes.summary.taintedBlockedCount,
            reviewedAt: reviewRes.summary.reviewedAt
          },
          items: updatedItems,
          results
        }
        if (committedOk.length > 0) {
          const firstOk = committedOk[0]
          assistantMsg.savedToMemfw = {
            id: firstOk.id || null,
            title: firstOk.title,
            type: firstOk.type || 'decision',
            privacy: firstOk.privacy || null,
            supersededMemoryId: firstOk.supersededMemoryId || null,
            count: committedOk.length,
            autoCommitted: true,
            savedAt: now
          }
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo?.path || null,
            worktreeName: worktreeInfo?.displayName || '',
            type: 'memory.proposal_committed',
            payload: {
              proposalId: bundle.id,
              writtenCount: committedOk.length,
              supersededCount: commitRes?.supersededCount || 0,
              failedCount: commitRes?.failedCount || 0,
              autoCommitted: true,
              partialCommit: hasDeferred,
              blockedTaintedCount: reviewRes.summary.taintedBlockedCount
            }
          })
        }
        return assistantMsg.memoryProposal
      }
      return bundle
    } catch {
      return null
    }
  }

  async function proposeMemfw({ threadId = null, msgId = null, items = null, source = 'user_click' } = {}) {
    const th = findThread(threadId)
    if (!th) return { ok: false, error: '未找到目标对话线程' }
    const targetMsg = msgId
      ? (th.messages || []).find((m) => m.id === msgId)
      : [...(th.messages || [])].reverse().find((m) => m.role === 'assistant' && m.content)
    if (!targetMsg) return { ok: false, error: '未找到目标消息' }

    const rawItems =
      Array.isArray(items) && items.length > 0
        ? items
        : extractMemoryProposalsFromMessage({
            content: targetMsg.content || '',
            worktreeName: targetMsg.worktreeName || th.worktreeName || ''
          })
    if (!rawItems || rawItems.length === 0) return { ok: false, error: '当前消息暂无可提炼的记忆内容' }

    const basePolicy = getPolicy() || {}
    const livePolicy =
      typeof resolvePolicyForWorktree === 'function'
        ? resolvePolicyForWorktree(basePolicy, {
            displayName: targetMsg.worktreeName || th.worktreeName || '',
            path: targetMsg.worktreePath || th.worktreePath || ''
          })
        : basePolicy
    const harnessCfg = sanitizeDecisionHarnessConfig(livePolicy?.decisionHarness)
    const bundle = await buildMemoryProposalBundle({
      rawItems,
      source,
      vaultRoot: memfwVaultRoot,
      bridge,
      memoryGateEvaluator: evaluateMemoryGate,
      memoryGateMode: harnessCfg.memoryGate || 'off',
      policy: livePolicy,
      fetchImpl
    })
    if (!bundle) return { ok: false, error: '未能生成有效记忆草案' }

    const domainKey = deriveProjectDomainKey({
      worktreeName: targetMsg.worktreeName || th.worktreeName || '',
      worktreePath: targetMsg.worktreePath || th.worktreePath || ''
    })
    if (domainKey) {
      bundle.defaultDomain = domainKey
      for (const it of bundle.items) {
        if (!it.domain) it.domain = domainKey
      }
    }

    targetMsg.memoryProposal = bundle
    th.updatedAt = Date.now()
    recordThreadEvent(th.id, {
      turnId: targetMsg.id,
      worktreePath: th.worktreePath || null,
      worktreeName: th.worktreeName || '',
      type: 'memory.proposal_staged',
      payload: {
        proposalId: bundle.id,
        source: bundle.source,
        itemCount: bundle.items.length,
        hasTaintedItems: Boolean(bundle.hasTaintedItems)
      }
    })
    for (const ev of bundle.securityAuditEvents || []) {
      const sanitized = sanitizeSecurityAuditEvent(ev)
      if (!sanitized) continue
      recordThreadEvent(th.id, {
        turnId: targetMsg.id,
        worktreePath: th.worktreePath || null,
        worktreeName: th.worktreeName || '',
        type: sanitized.type || 'security.memory_tainted',
        payload: sanitized
      })
    }
    persistAndNotify()
    return { ok: true, proposal: bundle, snapshot: getSnapshot(th.id) }
  }

  async function confirmMemfwProposal({
    threadId = null,
    msgId = null,
    proposalId = null,
    items = null,
    allowTaintedConfirm = false
  } = {}) {
    const explicitAllowTaintedConfirm = allowTaintedConfirm === true
    const preThread = findThread(threadId)
    if (!preThread) return { ok: false, error: '未找到目标对话线程' }
    const preTargetMsg = findTargetMsg(preThread, msgId, proposalId)
    if (!preTargetMsg || !preTargetMsg.memoryProposal) return { ok: false, error: '未找到待确认的记忆/进化提案' }
    const lockKey = `${preThread.id}:${proposalId || preTargetMsg.memoryProposal.id || preTargetMsg.id}`

    return withProposalConfirmLock(lockKey, async () => {
      const th = findThread(threadId)
      if (!th) return { ok: false, error: '未找到目标对话线程' }
      const targetMsg = findTargetMsg(th, msgId, proposalId)
      if (!targetMsg || !targetMsg.memoryProposal) return { ok: false, error: '未找到待确认的记忆/进化提案' }
      if (proposalId && targetMsg.memoryProposal.id !== proposalId) {
        return { ok: false, error: '提案 ID 不匹配，请刷新后重试' }
      }
      if (targetMsg.memoryProposal.status === 'committed') {
        return { ok: true, alreadyCommitted: true, proposal: targetMsg.memoryProposal, snapshot: getSnapshot(th.id) }
      }

      const defaultDomain = deriveProjectDomainKey({
        worktreeName: targetMsg.worktreeName || th.worktreeName || '',
        worktreePath: targetMsg.worktreePath || th.worktreePath || ''
      })
      const commitRes = await commitMemoryProposal({
        proposal: targetMsg.memoryProposal,
        submittedItems: items,
        vaultRoot: memfwVaultRoot,
        bridge,
        hubDir: skillHubDir,
        profilesDir: harnessProfilesDir,
        defaultDomain,
        allowTaintedConfirm: explicitAllowTaintedConfirm
      })
      for (const ev of commitRes.securityAuditEvents || []) {
        const sanitized = sanitizeSecurityAuditEvent(ev)
        if (!sanitized) continue
        recordThreadEvent(th.id, {
          turnId: targetMsg.id,
          worktreePath: th.worktreePath || null,
          worktreeName: th.worktreeName || '',
          type: sanitized.type || 'security.memory_tainted',
          payload: sanitized
        })
      }
      if (commitRes.alreadyCommitted) {
        return {
          ...commitRes,
          partialCommit: Boolean(targetMsg.memoryProposal.partialCommit),
          requiresSecondConfirm: Boolean(targetMsg.memoryProposal.requiresSecondConfirm),
          blockedTaintedIds: Array.isArray(targetMsg.memoryProposal.blockedTaintedIds)
            ? targetMsg.memoryProposal.blockedTaintedIds
            : [],
          proposal: targetMsg.memoryProposal,
          snapshot: getSnapshot(th.id)
        }
      }
      if (!commitRes.ok && (!commitRes.results || commitRes.results.length === 0)) {
        return { ...commitRes, snapshot: getSnapshot(th.id) }
      }

      invalidateMemfwHealth?.()
      const now = Date.now()
      const newResults = Array.isArray(commitRes.results) ? commitRes.results : []
      const newResultById = new Map(newResults.map((r) => [r.itemId, r]))
      const blockedTaintedIds = Array.isArray(commitRes.blockedTaintedIds) ? commitRes.blockedTaintedIds : []
      const hasBlockedTainted = blockedTaintedIds.length > 0
      const hasFailedWrites = Number(commitRes.failedCount || 0) > 0

      // Merge previous committed results with latest attempt results so mixed-batch partial commits
      // accumulate a complete receipt without losing earlier writes.
      const mergedResultsMap = new Map()
      for (const prev of targetMsg.memoryProposal.results || []) {
        if (prev?.ok && prev?.itemId) {
          mergedResultsMap.set(prev.itemId, prev)
        }
      }
      for (const row of newResults) {
        if (row?.itemId) {
          mergedResultsMap.set(row.itemId, row)
        }
      }
      const mergedResults = Array.from(mergedResultsMap.values())

      // Update per-item committed / tainted flags on the proposal (preserving immutable staged provenance & findings)
      const updatedItems = (targetMsg.memoryProposal.items || []).map((it) => {
        const row = newResultById.get(it.id)
        if (!row) return it
        if (row.ok) {
          return {
            ...it,
            committed: true,
            committedMemoryId: row.id || null,
            committedAt: row.savedAt || now,
            selected: false
          }
        }
        if (row.blocked && row.errorCode === 'SECURITY_MEMORY_TAINTED') {
          const mergedFindings = sanitizeFindingsForAudit([
            ...(Array.isArray(it.taintFindings) ? it.taintFindings : []),
            ...(Array.isArray(row.auditEvent?.findings) ? row.auditEvent.findings : [])
          ])
          return {
            ...it,
            tainted: true,
            taintSeverity: maxTaintSeverity(it.taintSeverity || 'none', row.taintSeverity || 'none'),
            taintReasons:
              Array.isArray(row.taintReasons) && row.taintReasons.length > 0 ? row.taintReasons : it.taintReasons || [],
            taintFindings: mergedFindings,
            requiresUserConfirm: true
          }
        }
        return it
      })

      const totalCommittedCount = mergedResults.filter((r) => r.ok && !r.undoneAt).length
      const partialCommit = Boolean(totalCommittedCount > 0 && (hasBlockedTainted || hasFailedWrites))
      const requiresSecondConfirm = Boolean(hasBlockedTainted)
      // P1-5 / P1-5c: Keep proposal `pending` whenever any tainted items remain blocked OR any selected write failed
      const nextStatus =
        !hasBlockedTainted && !hasFailedWrites && (commitRes.writtenCount > 0 || totalCommittedCount > 0)
          ? 'committed'
          : 'pending'

      targetMsg.memoryProposal = {
        ...targetMsg.memoryProposal,
        status: nextStatus,
        resolvedAt: nextStatus === 'committed' ? now : null,
        partialCommit,
        requiresSecondConfirm,
        blockedTaintedIds,
        hasTaintedItems: Boolean(targetMsg.memoryProposal.hasTaintedItems || updatedItems.some((it) => it.tainted)),
        items: updatedItems,
        results: mergedResults
      }
      const firstOk = mergedResults.find((r) => r.ok && !r.undoneAt)
      if (firstOk) {
        targetMsg.savedToMemfw = {
          id: firstOk.id || null,
          title: firstOk.title,
          type: firstOk.type || 'decision',
          privacy: firstOk.privacy || null,
          supersededMemoryId: firstOk.supersededMemoryId || null,
          count: totalCommittedCount,
          savedAt: now
        }
      }
      recordThreadEvent(th.id, {
        turnId: targetMsg.id,
        worktreePath: th.worktreePath || null,
        worktreeName: th.worktreeName || '',
        type: 'memory.proposal_committed',
        payload: {
          proposalId: targetMsg.memoryProposal.id,
          writtenCount: commitRes.writtenCount || 0,
          supersededCount: commitRes.supersededCount || 0,
          failedCount: commitRes.failedCount || 0,
          partialCommit,
          blockedTaintedCount: blockedTaintedIds.length
        }
      })
      th.updatedAt = now
      persistAndNotify()
      return {
        ...commitRes,
        partialCommit,
        requiresSecondConfirm,
        blockedTaintedIds,
        proposal: targetMsg.memoryProposal,
        snapshot: getSnapshot(th.id)
      }
    })
  }

  async function dismissMemfwProposal({ threadId = null, msgId = null, proposalId = null } = {}) {
    const th = findThread(threadId)
    if (!th) return { ok: false, error: '未找到目标对话线程' }
    const targetMsg = findTargetMsg(th, msgId, proposalId)
    if (!targetMsg || !targetMsg.memoryProposal) return { ok: false, error: '未找到待跳过的记忆提案' }
    const now = Date.now()
    targetMsg.memoryProposal = { ...targetMsg.memoryProposal, status: 'dismissed', resolvedAt: now }
    th.updatedAt = now
    persistAndNotify()
    return { ok: true, proposal: targetMsg.memoryProposal, snapshot: getSnapshot(th.id) }
  }

  async function undoMemfwProposalItem({ threadId = null, msgId = null, proposalId = null, memoryId = '' } = {}) {
    const cleanId = String(memoryId || '').trim()
    if (!cleanId) return { ok: false, error: '缺少要撤销的条目 ID' }
    const th = findThread(threadId)
    if (!th) return { ok: false, error: '未找到目标对话线程' }
    const targetMsg = findTargetMsg(th, msgId, proposalId)
    if (!targetMsg || !targetMsg.memoryProposal) return { ok: false, error: '未找到对应的写入回执' }

    const matchedRow = (targetMsg.memoryProposal.results || []).find((r) => r.id === cleanId)
    const undoRes = await executeUndoMemoryProposalItem({
      matchedRow,
      memoryId: cleanId,
      bridge,
      vaultRoot: memfwVaultRoot,
      harnessProfilesDir
    })
    if (!undoRes?.ok) return { ...undoRes, snapshot: getSnapshot(th.id) }

    invalidateMemfwHealth?.()
    const now = Date.now()
    targetMsg.memoryProposal = {
      ...targetMsg.memoryProposal,
      results: (targetMsg.memoryProposal.results || []).map((r) => (r.id === cleanId ? { ...r, undoneAt: now } : r))
    }
    const remainingOk = (targetMsg.memoryProposal.results || []).filter((r) => r.ok && !r.undoneAt)
    if (remainingOk.length === 0) targetMsg.savedToMemfw = null
    else if (targetMsg.savedToMemfw && typeof targetMsg.savedToMemfw === 'object') {
      targetMsg.savedToMemfw = { ...targetMsg.savedToMemfw, count: remainingOk.length }
    }
    recordThreadEvent(th.id, {
      turnId: targetMsg.id,
      worktreePath: th.worktreePath || null,
      worktreeName: th.worktreeName || '',
      type: 'memory.proposal_item_undone',
      payload: {
        proposalId: targetMsg.memoryProposal.id,
        memoryId: cleanId,
        destination: matchedRow?.destination || 'memfw'
      }
    })
    th.updatedAt = now
    persistAndNotify()
    return { ok: true, id: cleanId, proposal: targetMsg.memoryProposal, snapshot: getSnapshot(th.id) }
  }

  return {
    attachTurnMemoryProposals,
    proposeMemfw,
    confirmMemfwProposal,
    dismissMemfwProposal,
    undoMemfwProposalItem
  }
}
