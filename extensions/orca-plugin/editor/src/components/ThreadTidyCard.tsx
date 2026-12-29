import React, { useMemo, useState } from 'react'
import { AlertCircle, Archive, CheckCircle2, GitMerge, Loader2, Sparkles, Trash2, X } from 'lucide-react'
import { ThreadTidyPlan, ThreadTidySuggestion } from '../lib/types'

export interface ThreadTidyProgress {
  active: boolean
  phase: 'idle' | 'distilling' | 'applying' | 'done' | 'error'
  current: number
  total: number
  doneCount: number
  currentThreadId: string | null
  currentTitle: string
  elapsedMs: number
  lastMessage: string
  itemStates: Record<string, 'pending' | 'distilling' | 'done' | 'error'>
}

interface ThreadTidyCardProps {
  plan: ThreadTidyPlan | null
  loading: boolean
  applying: boolean
  progress?: ThreadTidyProgress | null
  error?: string | null
  onRefresh: () => void
  onApply: (actions: Array<{ threadId: string; action: string; targetThreadId?: string | null }>) => void
  onClose: () => void
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function actionBadge(action: ThreadTidySuggestion['action']) {
  if (action === 'supersede_into_latest') return { label: '合并经验', cls: 'tone-accent', Icon: GitMerge }
  if (action === 'discard_empty') return { label: '清理空壳', cls: 'tone-danger', Icon: Trash2 }
  return { label: '归档', cls: 'tone-neutral', Icon: Archive }
}

export function ThreadTidyCard({ plan, loading, applying, progress = null, error = null, onRefresh, onApply, onClose }: ThreadTidyCardProps) {
  const allSuggestions = useMemo(
    () => (plan?.groups || []).flatMap((g) => g.suggestions || []),
    [plan]
  )
  const [deselected, setDeselected] = useState<Set<string>>(() => new Set())
  const selected = allSuggestions.filter((s) => !deselected.has(s.threadId))
  const isBusy = applying || Boolean(progress?.active)
  const pct = progress && progress.total > 0
    ? Math.max(6, Math.min(100, Math.round((progress.doneCount / progress.total) * 100)))
    : 10

  const toggle = (id: string) => {
    setDeselected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <section className="fd-tidy-card" aria-label="工单自动归拢建议">
      <header className="fd-tidy-head">
        <div className="fd-tidy-title-row">
          <Sparkles size={13} className="fd-accent-icon" />
          <span className="fd-tidy-title">智能归拢与经验继承建议</span>
          {plan && (
            <span className="fd-status-pill tone-neutral">
              共 {plan.totalSuggestions} 条
            </span>
          )}
        </div>
        <div className="fd-tidy-head-actions">
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={loading || applying} onClick={onRefresh}>
            重新分析
          </button>
          <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onClose} aria-label="关闭整理建议">
            <X size={12} />
          </button>
        </div>
      </header>

      {isBusy && (
        <div className="fd-tidy-progress-box" role="status" aria-live="polite">
          <div className="fd-tidy-progress-head">
            <span className="fd-tidy-progress-label">
              <Loader2 size={12} className="fd-spin fd-accent-icon" />
              <span>
                {progress?.total
                  ? `正在归拢 ${progress.current || progress.doneCount}/${progress.total} · ${progress.lastMessage || '处理中…'}`
                  : '正在启动归拢与经验提炼任务…'}
              </span>
            </span>
            {progress && (
              <span className="fd-tidy-progress-time">{formatElapsed(progress.elapsedMs)}</span>
            )}
          </div>
          <div className="fd-tidy-progress-track">
            <div className="fd-tidy-progress-fill" style={{ width: `${pct}%` }} />
            <div className="fd-tidy-progress-shimmer" />
          </div>
        </div>
      )}

      {loading ? (
        <div className="fd-tidy-empty">
          <Loader2 size={13} className="fd-spin fd-accent-icon" />
          <span>正在调用本地决策模型分析各项目工单前后关系…</span>
        </div>
      ) : error ? (
        <div className="fd-tidy-empty" role="alert">
          <span>整理分析未完成：{error}</span>
          <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onRefresh}>
            重试
          </button>
        </div>
      ) : !plan || plan.groups.length === 0 ? (
        <div className="fd-tidy-empty">当前列表已经很清爽，没有需要归拢或归档的旧工单。</div>
      ) : (
        <>
          <div className="fd-tidy-groups">
            {plan.groups.map((g) => (
              <div key={g.project} className="fd-tidy-group">
                <div className="fd-tidy-group-head">
                  <span className="fd-tidy-project">{g.project}</span>
                  {g.anchorTitle && (
                    <span className="fd-tidy-anchor">
                      主线保留：<strong>{g.anchorTitle}</strong>
                    </span>
                  )}
                </div>
                <div className="fd-tidy-list">
                  {g.suggestions.map((s) => {
                    const checked = !deselected.has(s.threadId)
                    const badge = actionBadge(s.action)
                    const Icon = badge.Icon
                    const itemState = progress?.itemStates?.[s.threadId]
                    return (
                      <label
                        key={s.threadId}
                        className={`fd-tidy-row${checked ? ' is-checked' : ''}${itemState === 'distilling' ? ' is-running' : ''}${itemState === 'done' ? ' is-done' : ''}`}
                      >
                        <input type="checkbox" checked={checked} disabled={isBusy} onChange={() => toggle(s.threadId)} />
                        <div className="fd-tidy-row-body">
                          <div className="fd-tidy-row-title">{s.title}</div>
                          <div className="fd-tidy-row-meta">
                            <span>{s.turns} 轮</span>
                            <span>· {s.ageDays} 天前</span>
                            <span>· {s.reason}</span>
                            {s.source === 'systemone' && <span className="fd-tidy-model-pill">本地决策模型</span>}
                          </div>
                        </div>
                        {itemState === 'distilling' ? (
                          <span className="fd-status-pill tone-accent">
                            <Loader2 size={10} className="fd-spin" />
                            <span>处理中</span>
                          </span>
                        ) : itemState === 'done' ? (
                          <span className="fd-status-pill tone-ok">
                            <CheckCircle2 size={10} />
                            <span>已完成</span>
                          </span>
                        ) : itemState === 'error' ? (
                          <span className="fd-status-pill tone-danger">
                            <AlertCircle size={10} />
                            <span>失败</span>
                          </span>
                        ) : (
                          <span className={`fd-status-pill ${badge.cls}`}>
                            <Icon size={10} />
                            <span>{badge.label}</span>
                          </span>
                        )}
                      </label>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          <footer className="fd-tidy-foot">
            <span className="fd-tidy-note">历史对话 100% 保留可恢复；合并时自动提炼摘要并投入 memfw 异步队列。</span>
            <button
              type="button"
              className="fd-btn-primary fd-btn-sm"
              disabled={isBusy || selected.length === 0}
              onClick={() =>
                onApply(
                  selected.map((s) => ({
                    threadId: s.threadId,
                    action: s.action,
                    targetThreadId: s.targetThreadId || null
                  }))
                )
              }
            >
              {isBusy ? (
                <>
                  <Loader2 size={12} className="fd-spin" />
                  <span>{progress?.total ? `归拢中 ${progress.current || progress.doneCount}/${progress.total}…` : '归拢中…'}</span>
                </>
              ) : (
                `一键归拢并传递经验 (${selected.length})`
              )}
            </button>
          </footer>
        </>
      )}
    </section>
  )
}
