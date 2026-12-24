import React, { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  GitCompareArrows,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { MemoryProposalItem, MemoryProposalPayload } from '../lib/types'

const DESTINATION_OPTIONS = [
  { value: 'memfw', label: 'memfw 记忆' },
  { value: 'skill', label: 'Skill Hub 技能' },
  { value: 'harness', label: '本项目 Harness' }
] as const

const DESTINATION_LABELS: Record<string, string> = {
  memfw: 'memfw',
  skill: 'Skill Hub',
  harness: 'Harness'
}

const TYPE_OPTIONS = [
  { value: 'decision', label: '决策' },
  { value: 'pitfall', label: '踩坑' },
  { value: 'preference', label: '偏好' },
  { value: 'fact', label: '事实' },
  { value: 'open-question', label: '待决' }
] as const

const PRIVACY_OPTIONS = [
  { value: '', label: '默认隐私' },
  { value: 'local-private', label: '仅本机 (local-private)' },
  { value: 'shared', label: '共享 (shared)' },
  { value: 'public', label: '公开 (public)' }
] as const

function normalizeUiPrivacy(raw?: string): string {
  const clean = String(raw || '').trim().toLowerCase()
  if (clean === 'personal' || clean === 'private' || clean === 'local_private' || clean === 'local-private') {
    return 'local-private'
  }
  if (clean === 'shared' || clean === 'public') return clean
  return ''
}

const SOURCE_LABELS: Record<string, string> = {
  agent_propose: 'Agent 主动提案',
  brain_reply: '主管回复提炼',
  slash_remember: '/remember 提炼',
  trajectory_evolution: '轨迹自动进化提案',
  user_click: '消息提炼'
}

interface EditableDraft {
  id: string
  destination: 'memfw' | 'skill' | 'harness'
  selected: boolean
  title: string
  body: string
  type: string
  privacy: string
  cue: string
  evidence: string
  domain: string
  action: 'add' | 'supersede'
  targetMemoryId: string
}

function buildInitialDrafts(items: MemoryProposalItem[], defaultDomain = ''): Record<string, EditableDraft> {
  const map: Record<string, EditableDraft> = {}
  for (const it of items || []) {
    const firstSimilarId = it.suggestedTargetId || it.similarMemories?.[0]?.id || ''
    const rawDest = String(it.destination || 'memfw').toLowerCase()
    const destination: 'memfw' | 'skill' | 'harness' =
      rawDest === 'skill' || rawDest === 'harness' ? rawDest : 'memfw'
    map[it.id] = {
      id: it.id,
      destination,
      selected: it.committed ? false : it.selected !== false,
      title: it.title || '',
      body: it.body || '',
      type: it.type || 'decision',
      privacy: normalizeUiPrivacy(it.privacy),
      cue: it.cue || it.title || '',
      evidence: it.evidence || '',
      domain: it.domain || defaultDomain || '',
      action: it.action === 'supersede' && firstSimilarId ? 'supersede' : 'add',
      targetMemoryId: firstSimilarId
    }
  }
  return map
}

function buildReviewDigest(proposalId: string, selectedDrafts: EditableDraft[]): string {
  const normalized = selectedDrafts
    .map((d) => ({
      id: d.id,
      destination: d.destination,
      title: d.title,
      body: d.body,
      type: d.type,
      privacy: d.privacy,
      cue: d.cue,
      evidence: d.evidence,
      domain: d.domain,
      action: d.action,
      targetMemoryId: d.targetMemoryId
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return `${proposalId}::${JSON.stringify(normalized)}`
}

const TAINT_SEVERITY_RANK: Record<string, number> = {
  none: 0,
  medium: 1,
  high: 2,
  critical: 3
}

function highestSeverityLabel(severities: Array<string | undefined>): string {
  let best = 'high'
  let bestRank = 0
  for (const raw of severities) {
    const norm = String(raw || '').trim().toLowerCase()
    const rank = TAINT_SEVERITY_RANK[norm] ?? 0
    if (rank > bestRank) {
      best = norm
      bestRank = rank
    }
  }
  return best.toUpperCase()
}

export function MemoryProposalCard({
  proposal,
  busy = false,
  onConfirm,
  onDismiss,
  onUndoItem,
  onReopen
}: {
  proposal: MemoryProposalPayload
  busy?: boolean
  onConfirm: (items: EditableDraft[], opts?: { allowTaintedConfirm?: boolean }) => void | Promise<any>
  onDismiss: () => void
  onUndoItem?: (memoryId: string) => void
  onReopen?: () => void
}) {
  const [drafts, setDrafts] = useState<Record<string, EditableDraft>>(() =>
    buildInitialDrafts(proposal.items || [], proposal.defaultDomain || '')
  )
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null)
  const [undoingId, setUndoingId] = useState<string | null>(null)
  const [armedTaintedDigest, setArmedTaintedDigest] = useState<string | null>(null)

  useEffect(() => {
    setDrafts(buildInitialDrafts(proposal.items || [], proposal.defaultDomain || ''))
    setConfirmUndoId(null)
    setArmedTaintedDigest(null)
  }, [proposal.id])

  const items = proposal.items || []

  const committedResultByItem = useMemo(() => {
    const map = new Map<string, { id?: string | null; destination?: string }>()
    for (const r of proposal.results || []) {
      if (r.ok && r.itemId) map.set(r.itemId, { id: r.id, destination: r.destination })
    }
    return map
  }, [proposal.results])

  const committedItemIds = useMemo(() => {
    const set = new Set<string>()
    for (const it of items) {
      if (it.committed || committedResultByItem.has(it.id)) {
        set.add(it.id)
      }
    }
    return set
  }, [items, committedResultByItem])

  // Keep already-committed items deselected after a partial-batch commit without clobbering edits on pending items
  useEffect(() => {
    if (committedItemIds.size === 0) return
    setDrafts((prev) => {
      let changed = false
      const next: Record<string, EditableDraft> = { ...prev }
      for (const id of committedItemIds) {
        if (next[id]?.selected) {
          next[id] = { ...next[id], selected: false }
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [committedItemIds])

  const blockedResultByItem = useMemo(() => {
    const map = new Map<string, { severity?: string; error?: string | null }>()
    for (const r of proposal.results || []) {
      if (!r.ok && (r.blocked || r.errorCode === 'SECURITY_MEMORY_TAINTED' || r.tainted)) {
        map.set(r.itemId, { severity: r.taintSeverity, error: r.error })
      }
    }
    return map
  }, [proposal.results])

  const blockedIdsSet = useMemo(() => new Set(proposal.blockedTaintedIds || []), [proposal.blockedTaintedIds])

  const isItemTainted = (it: MemoryProposalItem) =>
    Boolean(it.tainted || blockedIdsSet.has(it.id) || blockedResultByItem.has(it.id))

  const draftList = items.map((it) => drafts[it.id]).filter(Boolean)
  const pendingItems = items.filter((it) => !committedItemIds.has(it.id))
  const uncommittedDrafts = draftList.filter((d) => !committedItemIds.has(d.id))
  const selectedDrafts = uncommittedDrafts.filter((d) => d.selected)
  const selectedCount = selectedDrafts.length
  const committedCount = committedItemIds.size
  const allSelected = pendingItems.length > 0 && selectedCount === pendingItems.length
  const hasNonMemfw = selectedDrafts.some((d) => d.destination !== 'memfw')

  const itemById = useMemo(() => new Map(items.map((it) => [it.id, it])), [items])
  const selectedTaintedItems = selectedDrafts
    .map((d) => itemById.get(d.id))
    .filter((it): it is MemoryProposalItem => Boolean(it && isItemTainted(it)))
  const needsTaintedSecondConfirm = selectedTaintedItems.length > 0
  const currentReviewDigest = useMemo(
    () => buildReviewDigest(proposal.id, selectedDrafts),
    [proposal.id, selectedDrafts]
  )
  const isSecondConfirmArmed = Boolean(
    needsTaintedSecondConfirm && armedTaintedDigest && armedTaintedDigest === currentReviewDigest
  )

  const updateDraft = (id: string, patch: Partial<EditableDraft>) => {
    if (committedItemIds.has(id)) return
    setArmedTaintedDigest(null)
    setDrafts((prev) => {
      const cur = prev[id]
      if (!cur) return prev
      return { ...prev, [id]: { ...cur, ...patch } }
    })
  }

  const applyBatchUnify = (patch: Partial<Pick<EditableDraft, 'destination' | 'type' | 'privacy'>>) => {
    const targetIds = new Set(
      (selectedCount > 0 ? selectedDrafts : uncommittedDrafts).map((d) => d.id)
    )
    if (targetIds.size === 0) return
    setArmedTaintedDigest(null)
    setDrafts((prev) => {
      const next: Record<string, EditableDraft> = { ...prev }
      for (const id of targetIds) {
        const cur = next[id]
        if (!cur || committedItemIds.has(id)) continue
        next[id] = { ...cur, ...patch }
      }
      return next
    })
  }

  const toggleSelectAll = () => {
    const nextSel = !allSelected
    setArmedTaintedDigest(null)
    setDrafts((prev) => {
      const next: Record<string, EditableDraft> = {}
      for (const [k, v] of Object.entries(prev)) {
        next[k] = committedItemIds.has(k) ? { ...v, selected: false } : { ...v, selected: nextSel }
      }
      return next
    })
  }

  const handlePrimaryConfirmClick = () => {
    if (busy || selectedCount === 0) return
    if (needsTaintedSecondConfirm) {
      if (!isSecondConfirmArmed) {
        setArmedTaintedDigest(currentReviewDigest)
        return
      }
      setArmedTaintedDigest(null)
      void onConfirm(uncommittedDrafts, { allowTaintedConfirm: true })
      return
    }
    setArmedTaintedDigest(null)
    void onConfirm(uncommittedDrafts, { allowTaintedConfirm: false })
  }

  // 1. Dismissed state
  if (proposal.status === 'dismissed') {
    return (
      <div className="fd-mem-card is-dismissed" data-mem-proposal-id={proposal.id}>
        <div className="fd-mem-dismissed-row">
          <span className="fd-row-gap">
            <BookmarkPlus size={12} />
            <span>已跳过本次记忆 / 进化沉淀</span>
          </span>
          {onReopen && (
            <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={busy} onClick={onReopen}>
              重新提炼
            </button>
          )}
        </div>
      </div>
    )
  }

  // 2. Committed receipt state
  if (proposal.status === 'committed') {
    const results = proposal.results || []
    const activeCount = results.filter((r) => r.ok && !r.undoneAt).length
    const supersededCount = results.filter((r) => r.ok && !r.undoneAt && r.action === 'supersede').length
    const failCount = results.filter((r) => !r.ok).length

    return (
      <div className="fd-mem-card is-committed" data-mem-proposal-id={proposal.id}>
        <div className="fd-mem-head">
          <div className="fd-row-gap">
            <span className="fd-status-pill tone-ok">
              <BookmarkCheck size={11} />
              <span>{proposal.autoCommitted ? '自动互审入库' : '已确认沉淀'}</span>
            </span>
            <span className="fd-mem-meta">
              生效 {activeCount} 项
              {supersededCount > 0 ? `（含替换 ${supersededCount} 条）` : ''}
              {failCount > 0 ? ` · 失败 ${failCount} 项` : ''}
            </span>
          </div>
        </div>
        <div className="fd-mem-receipt-list">
          {results.map((r) => {
            const dest = r.destination || 'memfw'
            const isUndone = Boolean(r.undoneAt)
            const canUndoMemfw = Boolean(dest === 'memfw' && r.ok && r.id && r.action === 'add' && !isUndone && onUndoItem)
            const canRollbackHarness = Boolean(dest === 'harness' && r.ok && r.id && r.canRollback && !isUndone && onUndoItem)
            const canUndo = canUndoMemfw || canRollbackHarness
            const armed = confirmUndoId === r.id
            return (
              <div
                key={`${r.itemId}-${r.id || 'err'}`}
                className={`fd-mem-receipt-row${!r.ok ? ' is-err' : ''}${isUndone ? ' is-undone' : ''}`}
              >
                <div className="fd-mem-receipt-main">
                  {r.ok ? (
                    <Check size={12} className="fd-mem-ok-ico" />
                  ) : (
                    <AlertTriangle size={12} className="fd-mem-err-ico" />
                  )}
                  <span className={`fd-mem-tag${dest !== 'memfw' ? ' is-sup' : ''}`}>
                    {DESTINATION_LABELS[dest] || dest}
                  </span>
                  <span className="fd-mem-receipt-title">{r.title}</span>
                  {r.id && <code className="fd-mem-id mono">#{r.id.slice(0, 18)}</code>}
                  {r.supersededMemoryId && (
                    <span className="fd-mem-tag is-sup">替换 #{r.supersededMemoryId.slice(0, 10)}</span>
                  )}
                  {isUndone && <span className="fd-mem-tag">{dest === 'harness' ? '已回滚' : '已撤销删除'}</span>}
                  {!r.ok && r.error && <span className="fd-mem-err-text">{r.error}</span>}
                </div>
                {canUndo && r.id && (
                  <button
                    type="button"
                    className={`fd-btn-ghost fd-btn-xs${armed ? ' is-danger' : ''}`}
                    disabled={undoingId === r.id}
                    onClick={async () => {
                      if (!armed) {
                        setConfirmUndoId(r.id!)
                        return
                      }
                      setUndoingId(r.id!)
                      try {
                        await onUndoItem!(r.id!)
                      } finally {
                        setUndoingId(null)
                        setConfirmUndoId(null)
                      }
                    }}
                  >
                    {armed ? <Trash2 size={11} /> : <RotateCcw size={11} />}
                    <span>
                      {undoingId === r.id
                        ? '处理中…'
                        : armed
                          ? dest === 'harness'
                            ? '确认回滚'
                            : '确认撤销'
                          : dest === 'harness'
                            ? '回滚'
                            : '撤销'}
                    </span>
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  // 3. Pending real-time selection & confirmation state
  const prevErrorsByItem = new Map<string, string>()
  for (const r of proposal.results || []) {
    if (!r.ok && r.error) prevErrorsByItem.set(r.itemId, r.error)
  }

  return (
    <div className="fd-mem-card is-pending" data-mem-proposal-id={proposal.id}>
      <div className="fd-mem-head">
        <div className="fd-row-gap">
          <span className="fd-status-pill tone-accent">
            <Sparkles size={11} />
            <span>{proposal.source === 'trajectory_evolution' ? '待确认进化 / 记忆沉淀' : '待确认写入 memfw'}</span>
          </span>
          <span className="fd-mem-meta">
            {committedCount > 0
              ? `已写入 ${committedCount} 项 · 待选 ${selectedCount}/${pendingItems.length} 项`
              : `已选 ${selectedCount}/${items.length} 项`}{' '}
            · {SOURCE_LABELS[proposal.source] || '记忆提案'}
          </span>
        </div>
        <div className="fd-row-gap">
          {pendingItems.length > 1 && (
            <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={busy} onClick={toggleSelectAll}>
              {allSelected ? '取消全选' : '全选待处理'}
            </button>
          )}
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={busy} onClick={onDismiss} title="暂不写入">
            <X size={12} />
            <span>暂不写入</span>
          </button>
        </div>
      </div>

      {pendingItems.length > 1 && (
        <div className="fd-mem-batch-bar" data-mem-batch-unify="true">
          <span className="fd-mem-batch-label">
            批量统一（{selectedCount > 0 ? `已选 ${selectedCount} 项` : `全部待处理 ${pendingItems.length} 项`}）：
          </span>
          <select
            className="fd-mem-select"
            defaultValue=""
            disabled={busy}
            aria-label="批量统一去向"
            onChange={(e) => {
              const v = e.target.value
              if (!v) return
              applyBatchUnify({ destination: v === 'skill' || v === 'harness' ? v : 'memfw' })
              e.target.value = ''
            }}
          >
            <option value="">去向…</option>
            {DESTINATION_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                全部 → {opt.label}
              </option>
            ))}
          </select>
          <select
            className="fd-mem-select"
            defaultValue=""
            disabled={busy}
            aria-label="批量统一类型"
            onChange={(e) => {
              const v = e.target.value
              if (!v) return
              applyBatchUnify({ type: v })
              e.target.value = ''
            }}
          >
            <option value="">类型…</option>
            {TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                全部设为 {opt.label}
              </option>
            ))}
          </select>
          <select
            className="fd-mem-select"
            defaultValue=""
            disabled={busy}
            aria-label="批量统一隐私"
            onChange={(e) => {
              const v = e.target.value
              if (v === '__none__') return
              applyBatchUnify({ privacy: v === '__default__' ? '' : v })
              e.target.value = '__none__'
            }}
          >
            <option value="__none__">隐私…</option>
            <option value="__default__">全部设为默认隐私</option>
            {PRIVACY_OPTIONS.filter((opt) => opt.value !== '').map((opt) => (
              <option key={opt.value} value={opt.value}>
                全部设为 {opt.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {proposal.partialCommit && committedCount > 0 && (
        <div className="fd-mem-partial-banner" role="status">
          <Check size={12} className="fd-mem-ok-ico" />
          <span>
            本批次已有 {committedCount} 条安全记忆写入成功（已锁定防重复提交）；其余受拦截条目需核对后二次确认。
          </span>
        </div>
      )}

      <div className="fd-mem-items">
        {items.map((it) => {
          const d = drafts[it.id]
          if (!d) return null
          const isCommitted = committedItemIds.has(it.id)
          const committedMeta = committedResultByItem.get(it.id)
          const committedId = it.committedMemoryId || committedMeta?.id || null
          const tainted = !isCommitted && isItemTainted(it)
          const taintSev = String(it.taintSeverity || blockedResultByItem.get(it.id)?.severity || 'high').toUpperCase()
          const itemDisabled = busy || isCommitted
          const simList = it.similarMemories || []
          const firstSim = simList[0] || null
          const itemErr = isCommitted ? undefined : prevErrorsByItem.get(it.id)
          const gateProb =
            typeof it.memoryGate?.worthSavingProb === 'number'
              ? `${Math.round(it.memoryGate.worthSavingProb * 100)}%`
              : null

          return (
            <div
              key={it.id}
              className={`fd-mem-item${
                isCommitted
                  ? ' is-committed'
                  : d.selected
                    ? ' is-selected'
                    : ' is-unselected'
              }${tainted ? ' is-tainted' : ''}`}
              data-mem-item-id={it.id}
              data-mem-tainted={tainted ? 'true' : undefined}
              data-mem-committed={isCommitted ? 'true' : undefined}
            >
              <div className="fd-mem-item-top">
                <label className="fd-mem-check-wrap" title={isCommitted ? '已写入（不可重复提交）' : '勾选以确认沉淀'}>
                  <input
                    type="checkbox"
                    checked={isCommitted ? false : d.selected}
                    disabled={itemDisabled}
                    onChange={(e) => updateDraft(it.id, { selected: e.target.checked })}
                  />
                </label>
                <input
                  type="text"
                  className="fd-mem-title-input"
                  value={d.title}
                  disabled={itemDisabled}
                  placeholder="标题（简明扼要）"
                  onChange={(e) => updateDraft(it.id, { title: e.target.value })}
                />
                {isCommitted && (
                  <span className="fd-mem-tag is-committed">
                    <Check size={10} />
                    <span>已写入{committedId ? ` #${committedId.slice(0, 10)}` : ''}</span>
                  </span>
                )}
              </div>

              <div className="fd-mem-controls-row">
                <select
                  className="fd-mem-select is-action"
                  value={d.destination}
                  disabled={itemDisabled}
                  onChange={(e) =>
                    updateDraft(it.id, {
                      destination:
                        e.target.value === 'skill' || e.target.value === 'harness' ? e.target.value : 'memfw'
                    })
                  }
                  aria-label="沉淀去向"
                >
                  {DESTINATION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      → {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  className="fd-mem-select"
                  value={d.type}
                  disabled={itemDisabled}
                  onChange={(e) => updateDraft(it.id, { type: e.target.value })}
                  aria-label="条目类型"
                >
                  {TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                {d.destination === 'memfw' && (
                  <select
                    className="fd-mem-select"
                    value={d.privacy}
                    disabled={itemDisabled}
                    onChange={(e) => updateDraft(it.id, { privacy: e.target.value })}
                    aria-label="隐私级别"
                  >
                    {PRIVACY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}
                {d.destination === 'memfw' && firstSim && (
                  <select
                    className="fd-mem-select is-action"
                    value={d.action}
                    disabled={itemDisabled}
                    onChange={(e) =>
                      updateDraft(it.id, {
                        action: e.target.value === 'supersede' ? 'supersede' : 'add',
                        targetMemoryId: d.targetMemoryId || firstSim.id
                      })
                    }
                    aria-label="写入方式"
                  >
                    <option value="add">新增条目</option>
                    <option value="supersede">替换 #{(d.targetMemoryId || firstSim.id).slice(0, 10)}</option>
                  </select>
                )}
                {tainted && (
                  <span className="fd-mem-tag is-danger">
                    <ShieldAlert size={10} />
                    <span>疑似污染 · {taintSev} · 需二次确认</span>
                  </span>
                )}
                {d.destination === 'harness' && d.domain && (
                  <span className="fd-mem-tag is-sup">项目: {d.domain}</span>
                )}
                {d.destination === 'memfw' && it.recommendedAction === 'skip' && (
                  <span className="fd-mem-tag is-warn">疑似重复 · 默认未勾</span>
                )}
                {d.destination === 'memfw' && it.recommendedAction === 'supersede' && (
                  <span className="fd-mem-tag is-sup">建议替换旧记忆</span>
                )}
                {gateProb && d.destination === 'memfw' && <span className="fd-mem-tag">Gate4 {gateProb}</span>}
              </div>

              {tainted && Array.isArray(it.taintReasons) && it.taintReasons.length > 0 && (
                <div className="fd-mem-taint-warn" role="alert">
                  <ShieldAlert size={12} />
                  <span>安全告警：{it.taintReasons.slice(0, 2).join('；')}</span>
                </div>
              )}

              {d.destination === 'memfw' && firstSim && (
                <div className="fd-mem-similar">
                  <GitCompareArrows size={11} />
                  <span>
                    库中相似记忆 <code className="mono">#{firstSim.id.slice(0, 10)}</code> · {firstSim.title}
                  </span>
                </div>
              )}

              {d.destination === 'skill' && (
                <div className="fd-mem-triplet-fields">
                  <input
                    type="text"
                    className="fd-mem-sub-input"
                    value={d.cue}
                    disabled={itemDisabled}
                    placeholder="Cue（触发场景：什么报错/现象时启用此规则）"
                    onChange={(e) => updateDraft(it.id, { cue: e.target.value })}
                  />
                  <input
                    type="text"
                    className="fd-mem-sub-input"
                    value={d.evidence}
                    disabled={itemDisabled}
                    placeholder="Evidence（实证依据 · 必填：真实命令/测试输出/截图证明）"
                    onChange={(e) => updateDraft(it.id, { evidence: e.target.value })}
                  />
                </div>
              )}

              {d.destination === 'harness' && (
                <input
                  type="text"
                  className="fd-mem-sub-input"
                  value={d.evidence}
                  disabled={itemDisabled}
                  placeholder="Evidence（变更依据：哪次轨迹/测试证明需要追加此项目规则）"
                  onChange={(e) => updateDraft(it.id, { evidence: e.target.value })}
                />
              )}

              <textarea
                className="fd-mem-body-input"
                rows={3}
                value={d.body}
                disabled={itemDisabled}
                placeholder={
                  d.destination === 'skill'
                    ? 'Lesson（可执行做法/规避规则）'
                    : d.destination === 'harness'
                      ? '追加到本项目 Harness Profile 的约束规则'
                      : '记忆正文（事实、结论、约束或验证依据）'
                }
                onChange={(e) => updateDraft(it.id, { body: e.target.value })}
              />

              {itemErr && (
                <div className="fd-mem-item-err">
                  <AlertTriangle size={11} />
                  <span>{itemErr}</span>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {isSecondConfirmArmed && (
        <div className="fd-mem-second-confirm" role="alert" data-mem-second-confirm="armed">
          <div className="fd-mem-second-confirm-copy">
            <ShieldAlert size={13} />
            <span>
              已选 {selectedTaintedItems.length} 条疑似污染提案（最高风险{' '}
              {highestSeverityLabel(
                selectedTaintedItems.map((it) => it.taintSeverity || blockedResultByItem.get(it.id)?.severity)
              )}
              ）。请核对上述内容后再次点击确认强制写入；若修改内容或勾选，二次确认将自动重置。
            </span>
          </div>
          <div className="fd-row-gap">
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              disabled={busy}
              onClick={() => setArmedTaintedDigest(null)}
            >
              取消二次确认
            </button>
            <button
              type="button"
              className="fd-btn-danger fd-btn-sm"
              disabled={busy || selectedCount === 0}
              onClick={handlePrimaryConfirmClick}
            >
              <ShieldAlert size={12} />
              <span>{busy ? '写入中…' : `确认风险并写入（${selectedCount} 项）`}</span>
            </button>
          </div>
        </div>
      )}

      <div className="fd-mem-foot">
        <span className="fd-mem-hint">
          {needsTaintedSecondConfirm
            ? '所选包含疑似污染项，需人工显式二次确认后才允许写入'
            : '勾选并核对后才正式生效（支持 memfw / Skill Hub / 项目 Harness 一卡分流）'}
        </span>
        {!isSecondConfirmArmed && (
          <button
            type="button"
            className="fd-btn-primary fd-btn-sm"
            disabled={busy || selectedCount === 0}
            onClick={handlePrimaryConfirmClick}
          >
            {needsTaintedSecondConfirm ? <ShieldAlert size={12} /> : <BookmarkCheck size={12} />}
            <span>
              {busy
                ? '写入中…'
                : needsTaintedSecondConfirm
                  ? `核对风险并进入二次确认（${selectedCount} 项）`
                  : hasNonMemfw
                    ? `确认沉淀所选（${selectedCount} 项）`
                    : `确认写入 memfw（${selectedCount} 条）`}
            </span>
          </button>
        )}
      </div>
    </div>
  )
}
