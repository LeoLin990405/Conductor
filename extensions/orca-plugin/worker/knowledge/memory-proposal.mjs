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
import fs from 'node:fs'
import path from 'node:path'

export const PROPOSAL_ALLOWED_TYPES = new Set(['decision', 'pitfall', 'preference', 'fact', 'open-question'])
export const PROPOSAL_ALLOWED_PRIVACY = new Set(['', 'personal', 'shared', 'public'])
export const STAGED_PROPOSALS_FILENAME = 'memfw-proposals.jsonl'
const MAX_PROPOSAL_ITEMS = 6

function normalizeType(rawType) {
  const clean = String(rawType || '').trim().toLowerCase()
  if (PROPOSAL_ALLOWED_TYPES.has(clean)) return clean
  if (clean === 'lesson' || clean === 'bug' || clean === 'gotcha') return 'pitfall'
  if (clean === 'pref' || clean === 'style' || clean === 'rule') return 'preference'
  if (clean === 'question' || clean === 'unknown') return 'open-question'
  return 'decision'
}

function normalizePrivacy(rawPrivacy) {
  const clean = String(rawPrivacy || '').trim().toLowerCase()
  return PROPOSAL_ALLOWED_PRIVACY.has(clean) ? clean : ''
}

function mapTypeForMemfwCli(type) {
  // memfw CLI accepts: decision, fact, open-question, preference, procedure, event, summary, note, etc.
  // Keep pitfall as `decision` or `fact` if memfw rejects custom types? memfw-briefs ALLOWED_TYPES has
  // fact, decision, preference, lesson, constraint, open-question, note. Map pitfall -> lesson.
  if (type === 'pitfall') return 'lesson'
  return type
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
export function normalizeRawMemoryProposals(rawItems = [], { defaultSource = 'agent_propose' } = {}) {
  const list = Array.isArray(rawItems) ? rawItems : []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const title = cleanText(String(item.title || '').replace(/\s+/g, ' '), 120)
    const body = cleanText(item.body || item.content || '', 6000)
    if (title.length < 2 || body.length < 6) continue
    const key = makeProposalKey(title, body)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 48) : `mpi_${crypto.randomBytes(4).toString('hex')}`,
      title,
      body,
      type: normalizeType(item.type),
      privacy: normalizePrivacy(item.privacy),
      reason: cleanText(item.reason || '', 220),
      source: String(item.source || defaultSource).trim().slice(0, 32)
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

  const enrichedItems = []
  for (const item of normalized) {
    let similarMemories = []
    if (typeof bridge?.recall === 'function') {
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
    if (memoryGateMode && memoryGateMode !== 'off' && typeof memoryGateEvaluator === 'function') {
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

    enrichedItems.push({
      ...item,
      recommendedAction,
      action: recommendedAction === 'supersede' && suggestedTargetId ? 'supersede' : 'add',
      selected: recommendedAction !== 'skip',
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
    id: `mp_${crypto.randomBytes(5).toString('hex')}`,
    status: 'pending',
    source,
    createdAt: Date.now(),
    resolvedAt: null,
    vaultRoot: vaultRoot || null,
    items: enrichedItems,
    results: []
  }
}

/**
 * Commit user-selected & edited proposal items into `memfw` (only called after explicit confirmation).
 */
export async function commitMemoryProposal({
  proposal,
  submittedItems = null,
  vaultRoot = '',
  bridge = null
} = {}) {
  if (!proposal || !Array.isArray(proposal.items)) {
    return { ok: false, error: '无效的记忆确认提案' }
  }
  if (!bridge || typeof bridge.add !== 'function') {
    return { ok: false, error: 'memfw 写入桥接不可用' }
  }

  const baseById = new Map(proposal.items.map((it) => [it.id, it]))
  const incoming = Array.isArray(submittedItems) && submittedItems.length > 0 ? submittedItems : proposal.items
  const toCommit = []
  for (const raw of incoming) {
    if (!raw || raw.selected === false) continue
    const base = baseById.get(raw.id) || {}
    const title = cleanText(String(raw.title ?? base.title ?? '').replace(/\s+/g, ' '), 120)
    const body = cleanText(raw.body ?? base.body ?? '', 6000)
    const type = normalizeType(raw.type ?? base.type ?? 'decision')
    const privacy = normalizePrivacy(raw.privacy ?? base.privacy ?? '')
    const action = raw.action === 'supersede' ? 'supersede' : 'add'
    const targetMemoryId = String(raw.targetMemoryId ?? raw.suggestedTargetId ?? base.suggestedTargetId ?? '').trim()
    toCommit.push({
      itemId: String(raw.id || base.id || `mpi_${toCommit.length + 1}`),
      title,
      body,
      type,
      privacy,
      action,
      targetMemoryId
    })
  }

  if (toCommit.length === 0) {
    return { ok: false, error: '请至少勾选 1 条要写入 memfw 的记忆' }
  }

  const results = []
  let writtenCount = 0
  let supersededCount = 0
  let failedCount = 0

  for (const item of toCommit) {
    if (item.title.length < 2 || item.body.length < 6) {
      failedCount += 1
      results.push({
        itemId: item.itemId,
        ok: false,
        action: item.action,
        title: item.title,
        error: '标题或正文过短'
      })
      continue
    }

    let res = null
    let effectiveAction = item.action
    if (item.action === 'supersede' && item.targetMemoryId && typeof bridge.supersede === 'function') {
      res = await bridge
        .supersede({
          memoryId: item.targetMemoryId,
          title: item.title,
          body: item.body,
          vaultRoot,
          dryRun: false
        })
        .catch((err) => ({ ok: false, error: String(err?.message || err) }))
    } else {
      effectiveAction = 'add'
      const cliType = mapTypeForMemfwCli(item.type)
      res = await bridge
        .add({
          title: item.title,
          body: item.body,
          type: cliType,
          privacy: item.privacy,
          epistemic: item.type === 'decision' || item.type === 'preference' ? 'judgment' : 'fact',
          vaultRoot,
          dryRun: false
        })
        .catch((err) => ({ ok: false, error: String(err?.message || err) }))
    }

    if (res?.ok) {
      writtenCount += 1
      if (effectiveAction === 'supersede') supersededCount += 1
      results.push({
        itemId: item.itemId,
        ok: true,
        action: effectiveAction,
        id: res.id || null,
        supersededMemoryId: res.supersededMemoryId || (effectiveAction === 'supersede' ? item.targetMemoryId : null),
        title: res.title || item.title,
        type: item.type,
        privacy: res.privacy || item.privacy || null,
        savedAt: Date.now(),
        undoneAt: null
      })
    } else {
      failedCount += 1
      results.push({
        itemId: item.itemId,
        ok: false,
        action: effectiveAction,
        title: item.title,
        error: res?.error || '写入 memfw 失败',
        errorCode: res?.errorCode || null,
        tombstoned: Boolean(res?.tombstoned)
      })
    }
  }

  return {
    ok: writtenCount > 0,
    writtenCount,
    supersededCount,
    failedCount,
    results,
    ...(writtenCount === 0 ? { error: results[0]?.error || '全部条目写入失败' } : {})
  }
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
  sanitizeDecisionHarnessConfig,
  evaluateMemoryGate,
  bridge,
  memfwVaultRoot,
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

  async function attachTurnMemoryProposals({ thread, assistantMsg, worktreeInfo, scratchDir, brainProposals, harnessCfg, policy }) {
    try {
      const stagedFromCli = drainStagedMemoryProposals(scratchDir)
      const fromBrain = Array.isArray(brainProposals) ? brainProposals : []
      const combined = [...stagedFromCli, ...fromBrain]
      if (combined.length === 0) return null
      const bundle = await buildMemoryProposalBundle({
        rawItems: combined,
        source: stagedFromCli.length > 0 ? 'agent_propose' : 'brain_reply',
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
        payload: { proposalId: bundle.id, source: bundle.source, itemCount: bundle.items.length }
      })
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

    const livePolicy = getPolicy() || {}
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

    targetMsg.memoryProposal = bundle
    th.updatedAt = Date.now()
    recordThreadEvent(th.id, {
      turnId: targetMsg.id,
      worktreePath: th.worktreePath || null,
      worktreeName: th.worktreeName || '',
      type: 'memory.proposal_staged',
      payload: { proposalId: bundle.id, source: bundle.source, itemCount: bundle.items.length }
    })
    persistAndNotify()
    return { ok: true, proposal: bundle, snapshot: getSnapshot(th.id) }
  }

  async function confirmMemfwProposal({ threadId = null, msgId = null, proposalId = null, items = null } = {}) {
    const th = findThread(threadId)
    if (!th) return { ok: false, error: '未找到目标对话线程' }
    const targetMsg = findTargetMsg(th, msgId, proposalId)
    if (!targetMsg || !targetMsg.memoryProposal) return { ok: false, error: '未找到待确认的 memfw 记忆提案' }
    if (proposalId && targetMsg.memoryProposal.id !== proposalId) {
      return { ok: false, error: '记忆提案 ID 不匹配，请刷新后重试' }
    }
    if (targetMsg.memoryProposal.status === 'committed') {
      return { ok: true, alreadyCommitted: true, proposal: targetMsg.memoryProposal, snapshot: getSnapshot(th.id) }
    }

    const commitRes = await commitMemoryProposal({
      proposal: targetMsg.memoryProposal,
      submittedItems: items,
      vaultRoot: memfwVaultRoot,
      bridge
    })
    if (!commitRes.ok && (!commitRes.results || commitRes.results.length === 0)) {
      return { ...commitRes, snapshot: getSnapshot(th.id) }
    }

    invalidateMemfwHealth?.()
    const now = Date.now()
    targetMsg.memoryProposal = {
      ...targetMsg.memoryProposal,
      status: commitRes.writtenCount > 0 ? 'committed' : 'pending',
      resolvedAt: commitRes.writtenCount > 0 ? now : null,
      results: commitRes.results || []
    }
    const firstOk = (commitRes.results || []).find((r) => r.ok)
    if (firstOk) {
      targetMsg.savedToMemfw = {
        id: firstOk.id || null,
        title: firstOk.title,
        type: firstOk.type || 'decision',
        privacy: firstOk.privacy || null,
        supersededMemoryId: firstOk.supersededMemoryId || null,
        count: commitRes.writtenCount,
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
        failedCount: commitRes.failedCount || 0
      }
    })
    th.updatedAt = now
    persistAndNotify()
    return { ...commitRes, proposal: targetMsg.memoryProposal, snapshot: getSnapshot(th.id) }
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
    if (!cleanId) return { ok: false, error: '缺少要撤销的 memfw 记忆 ID' }
    const th = findThread(threadId)
    if (!th) return { ok: false, error: '未找到目标对话线程' }
    const targetMsg = findTargetMsg(th, msgId, proposalId)
    if (!targetMsg || !targetMsg.memoryProposal) return { ok: false, error: '未找到对应的记忆写入回执' }
    if (typeof bridge.delete !== 'function') return { ok: false, error: 'memfw 撤销删除桥接不可用' }

    const delRes = await bridge.delete({ memoryId: cleanId, vaultRoot: memfwVaultRoot, dryRun: false })
    if (!delRes?.ok) return { ...delRes, snapshot: getSnapshot(th.id) }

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
      payload: { proposalId: targetMsg.memoryProposal.id, memoryId: cleanId }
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
