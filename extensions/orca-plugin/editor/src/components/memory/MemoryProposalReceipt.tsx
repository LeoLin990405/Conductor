import React, { useState } from 'react'
import { AlertTriangle, BookmarkCheck, BookmarkPlus, Check, RotateCcw, Trash2 } from 'lucide-react'
import { MemoryProposalPayload } from '../../lib/types'
import { DESTINATION_LABELS } from './memoryProposalHelpers'

export function MemoryProposalDismissed({
  proposal,
  busy,
  onReopen
}: {
  proposal: MemoryProposalPayload
  busy: boolean
  onReopen?: () => void
}) {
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

export function MemoryProposalReceipt({
  proposal,
  onUndoItem
}: {
  proposal: MemoryProposalPayload
  onUndoItem?: (memoryId: string) => void
}) {
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null)
  const [undoingId, setUndoingId] = useState<string | null>(null)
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
                {r.ok ? <Check size={12} className="fd-mem-ok-ico" /> : <AlertTriangle size={12} className="fd-mem-err-ico" />}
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
