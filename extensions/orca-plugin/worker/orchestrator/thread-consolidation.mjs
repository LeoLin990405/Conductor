/**
 * worker/orchestrator/thread-consolidation.mjs — Project-Aware Thread Consolidation & Experience Handoff (v19.9.0)
 *
 * Solves ticket-list sprawl across multi-milestone projects (e.g. v0.8.4 -> v0.8.5 -> v10.2 -> PR #138):
 *   - 4-state reversible lifecycle: `active` | `superseded` | `archived` (+ empty shell `discard_empty`)
 *   - Hard safety guards: NEVER proposes touching `running` threads, `person` (needs decision/review)
 *     threads, or the newest active anchor thread of a project.
 *   - Uses local SystemOne Decision Model (`classifyThreadLifecycleAction`) with conservative fallback.
 *   - Distills compact, secret-free `inheritedHandoffs[]` onto the anchor thread AND optionally enqueues
 *     experience entries into the existing `auto-memory-handoff` queue (no data loss, reversible restore).
 *
 * Pure Node.js 20+ ESM, zero runtime npm dependencies, zero cycles (`INV-SDD-3`).
 */

import { classifyThreadLifecycleAction } from '../decision/index.mjs'
import { enqueueMemoryCandidate, redactSecretTokens } from '../knowledge/index.mjs'
import { computeTicketStage } from './freehand-protocol.mjs'
import {
  collectThreadDistillationCorpus,
  buildDeterministicStructuredDigest,
  distillThreadExperience,
  selectVerifiedMemfwEntries
} from './thread-experience-distiller.mjs'

export const THREAD_LIFECYCLE_STATUSES = Object.freeze(['active', 'superseded', 'archived'])
const DAY_MS = 86_400_000

export function getThreadLifecycleStatus(thread) {
  const s = String(thread?.lifecycleStatus || 'active').trim().toLowerCase()
  return s === 'superseded' || s === 'archived' ? s : 'active'
}

function normalizePathKey(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

export function deriveProjectKey(thread) {
  const wn = String(thread?.worktreeName || '').trim()
  if (wn.includes(' · ')) {
    const head = wn.split(' · ')[0].trim()
    if (head) return head
  }
  const wp = normalizePathKey(thread?.worktreePath)
  if (wp) {
    const segs = wp.split('/').filter(Boolean)
    const last = segs.at(-1) || ''
    if (/^(main|master)$/i.test(last) && segs.length >= 2) return segs.at(-2) || last
    if (last) return last
  }
  return wn || '未归类工作区'
}

function cleanSnippet(raw, maxLen = 280) {
  const redacted = redactSecretTokens(String(raw || ''))
  const clean = redacted.replace(/\s+/g, ' ').trim()
  return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1))}…` : clean
}

export function extractThreadHandoffDigest(thread, now = Date.now()) {
  const corpus = collectThreadDistillationCorpus(thread)
  const structured = buildDeterministicStructuredDigest(corpus)
  return {
    sourceThreadId: String(thread?.id || ''),
    title: cleanSnippet(thread?.title || '历史工单', 120),
    worktreeName: String(thread?.worktreeName || ''),
    turns: corpus.turns,
    updatedAt: Number(thread?.updatedAt || 0),
    consolidatedAt: now,
    summary: structured.oneLiner,
    decisions: structured.decisions,
    pitfalls: structured.pitfalls,
    openRisks: structured.openRisks,
    keyFiles: structured.keyFiles,
    verifyCmds: structured.verifyCmds,
    decisionCount: structured.decisions.length,
    verifiedCount: structured.verifiedCount,
    droppedHallucinations: 0,
    distiller: 'deterministic-structured',
    redacted: true
  }
}

export function formatInheritedHandoffsBlock(thread, maxItems = 5) {
  const list = Array.isArray(thread?.inheritedHandoffs) ? thread.inheritedHandoffs : []
  if (list.length === 0) return ''
  const picked = list.slice(-Math.max(1, maxItems))
  const lines = [`[继承的历史工单经验（共 ${list.length} 条，展示最近 ${picked.length} 条）]`]
  for (const h of picked) {
    const files = Array.isArray(h?.keyFiles) && h.keyFiles.length > 0 ? ` | 文件: ${h.keyFiles.slice(0, 4).join(', ')}` : ''
    const tag = h?.distiller ? ` [${h.distiller}]` : ''
    lines.push(`- ${h.title} (${h.turns || 0}轮)${tag}${files}: ${cleanSnippet(h.summary, 200)}`)
    for (const d of (Array.isArray(h?.decisions) ? h.decisions : []).slice(0, 2)) {
      if (d?.choice) lines.push(`  · 决策: ${cleanSnippet(d.choice, 120)}`)
    }
    for (const p of (Array.isArray(h?.pitfalls) ? h.pitfalls : []).slice(0, 2)) {
      if (p?.symptom || p?.fix) lines.push(`  · 避坑: ${cleanSnippet(`${p.symptom} -> ${p.fix}`, 140)}`)
    }
    for (const r of (Array.isArray(h?.openRisks) ? h.openRisks : []).slice(0, 2)) {
      lines.push(`  · 遗留: ${cleanSnippet(r, 120)}`)
    }
  }
  return lines.join('\n')
}

function fallbackAction(candidate, hasAnchor) {
  const turns = Math.ceil((candidate.messages?.length || 0) / 2)
  if (turns === 0) return candidate.ageDays >= 1 ? 'discard_empty' : 'active_distinct'
  if (candidate.stageLabel === '已停止' || candidate.ageDays >= 7) {
    return hasAnchor ? 'supersede_into_latest' : 'archive_done'
  }
  return 'active_distinct'
}

/**
 * Analyze active threads per project and propose safe, reversible consolidation actions.
 * Read-only: never mutates `threads`.
 */
export async function planThreadConsolidation({
  threads = [],
  policy = {},
  activeAborts = null,
  runningJobsByThread = null,
  nowMs = Date.now(),
  classifierFn = classifyThreadLifecycleAction,
  fetchImpl = globalThis.fetch
} = {}) {
  const active = (Array.isArray(threads) ? threads : []).filter((t) => t && getThreadLifecycleStatus(t) === 'active')
  const byProject = new Map()
  for (const t of active) {
    const key = deriveProjectKey(t)
    const bucket = byProject.get(key) || []
    bucket.push(t)
    byProject.set(key, bucket)
  }

  const groups = []
  const counts = { supersede: 0, archive: 0, discard: 0 }
  const planStartedAt = Date.now()
  let classifierHealthy = true
  const maxClassifierBudgetMs = 12_000

  for (const [project, list] of byProject.entries()) {
    const sorted = [...list].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    const enriched = sorted.map((t) => {
      const running = Boolean(activeAborts?.has?.(t.id))
      const runningJobCount = Number(runningJobsByThread?.get?.(t.id) || 0)
      const stage = computeTicketStage(t, { isRunning: running, runningJobCount })
      const msgs = Array.isArray(t.messages) ? t.messages : []
      const turns = Math.ceil(msgs.length / 2)
      const ageDays = Math.max(0, Number(((nowMs - Number(t.updatedAt || nowMs)) / DAY_MS).toFixed(1)))
      return { thread: t, stage, running, runningJobCount, turns, ageDays }
    })

    // Pick newest substantive thread (>=1 turn) as the project's anchor main line
    const anchor = enriched.find((e) => e.turns > 0) || null
    const suggestions = []

    for (const item of enriched) {
      // Hard safety invariants: never touch running, needs-person, or the anchor itself
      if (item.running || item.runningJobCount > 0 || item.stage?.group === 'person') continue
      if (anchor && item.thread.id === anchor.thread.id) {
        // Standalone old stopped single-thread project (e.g. AlphaCN 11d ago stopped) can suggest archive
        if (sorted.length === 1 && (item.stage?.label === '已停止' || item.ageDays >= 10)) {
          suggestions.push({
            threadId: item.thread.id,
            title: item.thread.title || '新协作对话',
            turns: item.turns,
            ageDays: item.ageDays,
            stageLabel: item.stage?.label || '已停止',
            action: 'archive_done',
            targetThreadId: null,
            targetTitle: null,
            source: 'rule_stale_stopped',
            confidence: 0.9,
            reason: '项目下唯一工单已停止超过活跃窗口，可归档保持清爽'
          })
          counts.archive += 1
        }
        continue
      }

      if (item.turns === 0) {
        if (item.ageDays >= 1) {
          suggestions.push({
            threadId: item.thread.id,
            title: item.thread.title || '新协作对话',
            turns: 0,
            ageDays: item.ageDays,
            stageLabel: item.stage?.label || '新工单',
            action: 'discard_empty',
            targetThreadId: null,
            targetTitle: null,
            source: 'deterministic_empty',
            confidence: 1,
            reason: '0 轮空壳对话且超过 24 小时未活动'
          })
          counts.discard += 1
        }
        continue
      }

      const digest = extractThreadHandoffDigest(item.thread, nowMs)
      let cls = null
      const budgetLeft = Date.now() - planStartedAt < maxClassifierBudgetMs
      if (classifierHealthy && budgetLeft) {
        try {
          cls = await classifierFn({
            policy,
            thread: {
              title: item.thread.title || '',
              turns: item.turns,
              ageDays: item.ageDays,
              stageLabel: item.stage?.label || '',
              summary: digest.summary
            },
            latestThread: anchor
              ? { title: anchor.thread.title || '', turns: anchor.turns, ageDays: anchor.ageDays }
              : null,
            fetchImpl
          })
          if (cls?.source === 'fallback_error' || cls?.source === 'fallback_inactive') {
            classifierHealthy = false
          }
        } catch {
          classifierHealthy = false
          cls = { action: null, source: 'fallback_error', confidence: null }
        }
      } else {
        cls = { action: null, source: classifierHealthy ? 'fallback_budget' : 'fallback_circuit_open', confidence: null }
      }
      let action = cls?.action || fallbackAction({ messages: item.thread.messages, ageDays: item.ageDays, stageLabel: item.stage?.label || '' }, Boolean(anchor))
      if (action === 'supersede_into_latest' && !anchor) action = 'archive_done'
      if (action === 'discard_empty' && item.turns > 0) action = 'archive_done'
      if (action === 'active_distinct') continue

      if (action === 'supersede_into_latest') counts.supersede += 1
      else if (action === 'archive_done') counts.archive += 1

      suggestions.push({
        threadId: item.thread.id,
        title: item.thread.title || '历史工单',
        turns: item.turns,
        ageDays: item.ageDays,
        stageLabel: item.stage?.label || '等待追问',
        action,
        targetThreadId: action === 'supersede_into_latest' ? anchor?.thread?.id || null : null,
        targetTitle: action === 'supersede_into_latest' ? anchor?.thread?.title || null : null,
        source: cls?.source || 'fallback',
        confidence: cls?.confidence ?? null,
        reason:
          action === 'supersede_into_latest'
            ? `提炼经验并合入主线「${cleanSnippet(anchor?.thread?.title || '', 36)}」`
            : '归档出主列表（历史保留、可随时恢复）'
      })
    }

    if (suggestions.length > 0) {
      groups.push({
        project,
        anchorThreadId: anchor?.thread?.id || null,
        anchorTitle: anchor?.thread?.title || null,
        totalActive: enriched.length,
        suggestions
      })
    }
  }

  return {
    ok: true,
    groups,
    counts,
    totalSuggestions: counts.supersede + counts.archive + counts.discard,
    checkedAt: nowMs
  }
}

/**
 * Apply user-confirmed consolidation actions atomically and reversibly.
 * Accepts optional `distilledById` Map so callers can run async 35B/DeepSeek distillation beforehand.
 */
export function applyThreadConsolidation({
  threads = [],
  actions = [],
  distilledById = null,
  activeAborts = null,
  memoryBaseDir = undefined,
  enqueueMemoryFn = enqueueMemoryCandidate,
  recordThreadEvent = null,
  now = Date.now()
} = {}) {
  const list = Array.isArray(threads) ? threads.map((t) => t) : []
  const byId = new Map(list.map((t) => [t.id, t]))
  const deletedIds = new Set()
  const applied = { superseded: 0, archived: 0, discarded: 0, restored: 0, handoffsAdded: 0, memoriesQueued: 0 }
  const errors = []

  for (const act of Array.isArray(actions) ? actions : []) {
    const tid = String(act?.threadId || '').trim()
    const kind = String(act?.action || '').trim().toLowerCase()
    const src = byId.get(tid)
    if (!src) { errors.push(`未找到工单: ${tid}`); continue }

    if (kind === 'restore') {
      src.lifecycleStatus = 'active'
      src.supersededBy = null
      src.archivedAt = null
      src.updatedAt = now
      applied.restored += 1
      recordThreadEvent?.(src.id, { type: 'thread.restored', payload: { at: now } })
      continue
    }

    if (activeAborts?.has?.(src.id)) {
      errors.push(`工单正在运行中，已跳过: ${src.title || tid}`)
      continue
    }

    if (kind === 'discard_empty' || kind === 'discard') {
      const turns = Math.ceil((Array.isArray(src.messages) ? src.messages.length : 0) / 2)
      if (turns > 0) {
        errors.push(`非空工单拒绝直接删除，请改为归档: ${src.title || tid}`)
        continue
      }
      deletedIds.add(src.id)
      applied.discarded += 1
      continue
    }

    if (kind === 'archive_done' || kind === 'archive') {
      src.lifecycleStatus = 'archived'
      src.archivedAt = now
      src.updatedAt = Number(src.updatedAt || now)
      applied.archived += 1
      recordThreadEvent?.(src.id, { type: 'thread.archived', payload: { at: now } })
      continue
    }

    if (kind === 'supersede_into_latest' || kind === 'supersede') {
      const targetId = String(act?.targetThreadId || '').trim()
      const target = byId.get(targetId)
      if (!target || target.id === src.id) {
        errors.push(`合并目标无效，已改为归档: ${src.title || tid}`)
        src.lifecycleStatus = 'archived'
        src.archivedAt = now
        applied.archived += 1
        continue
      }
      const digest = (distilledById && typeof distilledById.get === 'function' && distilledById.get(src.id)) || extractThreadHandoffDigest(src, now)
      if (!Array.isArray(target.inheritedHandoffs)) target.inheritedHandoffs = []
      if (!target.inheritedHandoffs.some((h) => h?.sourceThreadId === digest.sourceThreadId)) {
        target.inheritedHandoffs.push(digest)
        applied.handoffsAdded += 1
      }
      src.lifecycleStatus = 'superseded'
      src.supersededBy = target.id
      src.archivedAt = now
      applied.superseded += 1
      recordThreadEvent?.(src.id, { type: 'thread.superseded', payload: { targetThreadId: target.id, distiller: digest.distiller, at: now } })
      recordThreadEvent?.(target.id, { type: 'thread.handoff_inherited', payload: { sourceThreadId: src.id, title: digest.title, distiller: digest.distiller, verifiedCount: digest.verifiedCount || 0 } })

      // Step 5: ONLY verified, grounded, injection-screened decisions/pitfalls enter long-term memfw queue
      try {
        if (typeof enqueueMemoryFn === 'function') {
          const verifiedItems = selectVerifiedMemfwEntries(digest, deriveProjectKey(src))
          for (const entry of verifiedItems) {
            const enq = enqueueMemoryFn(memoryBaseDir, entry)
            if (enq?.ok) applied.memoriesQueued += 1
          }
        }
      } catch {
        // non-blocking
      }
    }
  }

  return {
    ok: true,
    updatedThreads: list.filter((t) => !deletedIds.has(t.id)),
    applied,
    deletedIds: Array.from(deletedIds),
    errors
  }
}

export function createThreadTidyHandlers({
  getThreads,
  setThreads,
  getSnapshot,
  getPolicy,
  activeAborts,
  activeJobs,
  memoryBaseDir,
  recordThreadEvent,
  persistAndNotify
}) {
  const buildRunningMap = () => {
    const map = new Map()
    if (activeJobs && typeof activeJobs.values === 'function') {
      for (const j of activeJobs.values()) {
        if (j?.status === 'running' && j.threadId) map.set(j.threadId, (map.get(j.threadId) || 0) + 1)
      }
    }
    return map
  }
  let tidyProgress = {
    active: false,
    phase: 'idle',
    current: 0,
    total: 0,
    doneCount: 0,
    currentThreadId: null,
    currentTitle: '',
    startedAt: 0,
    elapsedMs: 0,
    lastMessage: '',
    applied: { superseded: 0, archived: 0, discarded: 0, handoffsAdded: 0, memoriesQueued: 0 },
    errors: [],
    itemStates: {}
  }

  const snapshotProgress = () => ({
    ...tidyProgress,
    elapsedMs: tidyProgress.active && tidyProgress.startedAt > 0
      ? Date.now() - tidyProgress.startedAt
      : tidyProgress.elapsedMs,
    applied: { ...tidyProgress.applied },
    errors: [...tidyProgress.errors],
    itemStates: { ...tidyProgress.itemStates }
  })

  const runApplyBatch = async ({ actions = [], distillerOpts = undefined } = {}) => {
    const cleanActions = Array.isArray(actions) ? actions.filter((a) => a && a.threadId) : []
    const itemStates = {}
    for (const act of cleanActions) itemStates[String(act.threadId)] = 'pending'
    tidyProgress = {
      active: true,
      phase: 'distilling',
      current: 0,
      total: cleanActions.length,
      doneCount: 0,
      currentThreadId: null,
      currentTitle: '',
      startedAt: Date.now(),
      elapsedMs: 0,
      lastMessage: cleanActions.length > 0 ? '准备开始归拢…' : '无可处理项',
      applied: { superseded: 0, archived: 0, discarded: 0, handoffsAdded: 0, memoriesQueued: 0 },
      errors: [],
      itemStates
    }
    let lastRes = { ok: true, applied: { ...tidyProgress.applied }, errors: [] }
    try {
      for (let i = 0; i < cleanActions.length; i += 1) {
        const act = cleanActions[i]
        const tid = String(act?.threadId || '').trim()
        const k = String(act?.action || '').trim().toLowerCase()
        const liveThreads = getThreads()
        const src = liveThreads.find((t) => t.id === tid)
        tidyProgress.current = i + 1
        tidyProgress.currentThreadId = tid
        tidyProgress.currentTitle = cleanSnippet(src?.title || tid, 48)
        tidyProgress.itemStates[tid] = 'distilling'

        const distilledById = new Map()
        if ((k === 'supersede_into_latest' || k === 'supersede') && src) {
          tidyProgress.phase = 'distilling'
          tidyProgress.lastMessage = `提炼经验与云端终审中：${tidyProgress.currentTitle}`
          distilledById.set(src.id, await distillThreadExperience(src, distillerOpts))
        } else {
          tidyProgress.phase = 'applying'
          tidyProgress.lastMessage = `更新工单状态：${tidyProgress.currentTitle}`
        }

        const stepRes = applyThreadConsolidation({
          threads: getThreads(),
          actions: [act],
          distilledById,
          activeAborts,
          memoryBaseDir,
          recordThreadEvent
        })
        if (stepRes.ok) {
          setThreads(stepRes.updatedThreads)
          persistAndNotify()
          tidyProgress.applied.superseded += stepRes.applied.superseded || 0
          tidyProgress.applied.archived += stepRes.applied.archived || 0
          tidyProgress.applied.discarded += stepRes.applied.discarded || 0
          tidyProgress.applied.handoffsAdded += stepRes.applied.handoffsAdded || 0
          tidyProgress.applied.memoriesQueued += stepRes.applied.memoriesQueued || 0
          if (stepRes.errors?.length) tidyProgress.errors.push(...stepRes.errors)
          tidyProgress.itemStates[tid] = stepRes.errors?.length ? 'error' : 'done'
        } else {
          tidyProgress.itemStates[tid] = 'error'
        }
        tidyProgress.doneCount = i + 1
        lastRes = stepRes
      }
      tidyProgress.phase = 'done'
      tidyProgress.currentThreadId = null
      tidyProgress.currentTitle = ''
      tidyProgress.elapsedMs = Date.now() - tidyProgress.startedAt
      tidyProgress.lastMessage = `已完成：合并 ${tidyProgress.applied.superseded} · 归档 ${tidyProgress.applied.archived} · 清理 ${tidyProgress.applied.discarded}`
      tidyProgress.active = false
      return {
        ...lastRes,
        applied: { ...tidyProgress.applied },
        errors: [...tidyProgress.errors],
        status: snapshotProgress(),
        snapshot: getSnapshot()
      }
    } catch (err) {
      tidyProgress.phase = 'error'
      tidyProgress.active = false
      tidyProgress.elapsedMs = Date.now() - tidyProgress.startedAt
      tidyProgress.lastMessage = String(err?.message || err || '归拢失败')
      return { ok: false, error: tidyProgress.lastMessage, status: snapshotProgress(), snapshot: getSnapshot() }
    }
  }

  return {
    planThreadTidy: async () => planThreadConsolidation({
      threads: getThreads(),
      policy: typeof getPolicy === 'function' ? getPolicy() : {},
      activeAborts,
      runningJobsByThread: buildRunningMap()
    }),
    getThreadTidyStatus: async () => ({
      ok: true,
      status: snapshotProgress(),
      snapshot: getSnapshot()
    }),
    applyThreadTidy: async ({ actions = [], distillerOpts = undefined, background = false } = {}) => {
      if (tidyProgress.active) {
        return { ok: true, alreadyRunning: true, started: false, status: snapshotProgress() }
      }
      if (background) {
        void runApplyBatch({ actions, distillerOpts })
        return { ok: true, started: true, status: snapshotProgress() }
      }
      return runApplyBatch({ actions, distillerOpts })
    },
    restoreThread: async ({ threadId } = {}) => {
      const res = applyThreadConsolidation({ threads: getThreads(), actions: [{ threadId, action: 'restore' }], activeAborts, memoryBaseDir, recordThreadEvent })
      if (res.ok) { setThreads(res.updatedThreads); persistAndNotify() }
      return { ...res, snapshot: getSnapshot(threadId || null) }
    }
  }
}
