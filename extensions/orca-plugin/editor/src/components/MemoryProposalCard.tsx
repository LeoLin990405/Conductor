import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  GitCompareArrows,
  RotateCcw,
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
  { value: 'personal', label: 'personal' },
  { value: 'shared', label: 'shared' },
  { value: 'public', label: 'public' }
] as const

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
      selected: it.selected !== false,
      title: it.title || '',
      body: it.body || '',
      type: it.type || 'decision',
      privacy: it.privacy || '',
      cue: it.cue || it.title || '',
      evidence: it.evidence || '',
      domain: it.domain || defaultDomain || '',
      action: it.action === 'supersede' && firstSimilarId ? 'supersede' : 'add',
      targetMemoryId: firstSimilarId
    }
  }
  return map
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
  onConfirm: (items: EditableDraft[]) => void
  onDismiss: () => void
  onUndoItem?: (memoryId: string) => void
  onReopen?: () => void
}) {
  const [drafts, setDrafts] = useState<Record<string, EditableDraft>>(() =>
    buildInitialDrafts(proposal.items || [], proposal.defaultDomain || '')
  )
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null)
  const [undoingId, setUndoingId] = useState<string | null>(null)

  useEffect(() => {
    setDrafts(buildInitialDrafts(proposal.items || [], proposal.defaultDomain || ''))
    setConfirmUndoId(null)
  }, [proposal.id])

  const items = proposal.items || []
  const draftList = items.map((it) => drafts[it.id]).filter(Boolean)
  const selectedDrafts = draftList.filter((d) => d.selected)
  const selectedCount = selectedDrafts.length
  const allSelected = items.length > 0 && selectedCount === items.length
  const hasNonMemfw = selectedDrafts.some((d) => d.destination !== 'memfw')

  const updateDraft = (id: string, patch: Partial<EditableDraft>) => {
    setDrafts((prev) => {
      const cur = prev[id]
      if (!cur) return prev
      return { ...prev, [id]: { ...cur, ...patch } }
    })
  }

  const toggleSelectAll = () => {
    const nextSel = !allSelected
    setDrafts((prev) => {
      const next: Record<string, EditableDraft> = {}
      for (const [k, v] of Object.entries(prev)) {
        next[k] = { ...v, selected: nextSel }
      }
      return next
    })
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
              <span>已确认沉淀</span>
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
            已选 {selectedCount}/{items.length} 项 · {SOURCE_LABELS[proposal.source] || '记忆提案'}
          </span>
        </div>
        <div className="fd-row-gap">
          {items.length > 1 && (
            <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={busy} onClick={toggleSelectAll}>
              {allSelected ? '取消全选' : '全选'}
            </button>
          )}
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={busy} onClick={onDismiss} title="暂不写入">
            <X size={12} />
            <span>暂不写入</span>
          </button>
        </div>
      </div>

      <div className="fd-mem-items">
        {items.map((it) => {
          const d = drafts[it.id]
          if (!d) return null
          const simList = it.similarMemories || []
          const firstSim = simList[0] || null
          const itemErr = prevErrorsByItem.get(it.id)
          const gateProb =
            typeof it.memoryGate?.worthSavingProb === 'number'
              ? `${Math.round(it.memoryGate.worthSavingProb * 100)}%`
              : null

          return (
            <div key={it.id} className={`fd-mem-item${d.selected ? ' is-selected' : ' is-unselected'}`}>
              <div className="fd-mem-item-top">
                <label className="fd-mem-check-wrap" title="勾选以确认沉淀">
                  <input
                    type="checkbox"
                    checked={d.selected}
                    disabled={busy}
                    onChange={(e) => updateDraft(it.id, { selected: e.target.checked })}
                  />
                </label>
                <input
                  type="text"
                  className="fd-mem-title-input"
                  value={d.title}
                  disabled={busy}
                  placeholder="标题（简明扼要）"
                  onChange={(e) => updateDraft(it.id, { title: e.target.value })}
                />
              </div>

              <div className="fd-mem-controls-row">
                <select
                  className="fd-mem-select is-action"
                  value={d.destination}
                  disabled={busy}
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
                  disabled={busy}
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
                    disabled={busy}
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
                    disabled={busy}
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
                    disabled={busy}
                    placeholder="Cue（触发场景：什么报错/现象时启用此规则）"
                    onChange={(e) => updateDraft(it.id, { cue: e.target.value })}
                  />
                  <input
                    type="text"
                    className="fd-mem-sub-input"
                    value={d.evidence}
                    disabled={busy}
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
                  disabled={busy}
                  placeholder="Evidence（变更依据：哪次轨迹/测试证明需要追加此项目规则）"
                  onChange={(e) => updateDraft(it.id, { evidence: e.target.value })}
                />
              )}

              <textarea
                className="fd-mem-body-input"
                rows={3}
                value={d.body}
                disabled={busy}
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

      <div className="fd-mem-foot">
        <span className="fd-mem-hint">勾选并核对后才正式生效（支持 memfw / Skill Hub / 项目 Harness 一卡分流）</span>
        <button
          type="button"
          className="fd-btn-primary fd-btn-sm"
          disabled={busy || selectedCount === 0}
          onClick={() => onConfirm(draftList)}
        >
          <BookmarkCheck size={12} />
          <span>
            {busy
              ? '写入中…'
              : hasNonMemfw
                ? `确认沉淀所选（${selectedCount} 项）`
                : `确认写入 memfw（${selectedCount} 条）`}
          </span>
        </button>
      </div>
    </div>
  )
}
