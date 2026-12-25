import React from 'react'
import { AlertCircle, ArrowUp, ArrowUpRight } from 'lucide-react'
import { CONFIRM_LABELS, MODE_LABELS } from './panelHelpers'

interface OverviewTabProps {
  attentionThreads: any[]
  runningThreads: any[]
  threads: any[]
  wsName: string
  policy: any
  metaBacklog: any
  draft: string
  sending: boolean
  onDraftChange: (v: string) => void
  onSendQuickTask: () => void
  onOpenWorkbench: (opts?: { threadId?: string | null; worktreePath?: string | null; newThread?: boolean } | null) => void
}

export function OverviewTab({
  attentionThreads,
  runningThreads,
  threads,
  wsName,
  policy,
  metaBacklog,
  draft,
  sending,
  onDraftChange,
  onSendQuickTask,
  onOpenWorkbench
}: OverviewTabProps) {
  const chunks: any[] = metaBacklog?.chunks || []
  const doneChunks = chunks.filter((c) => c.status === 'done' || c.status === 'committed').length
  const oracles: any[] = metaBacklog?.oracles || []
  const passedOracles = oracles.filter((o) => o.status === 'pass').length

  return (
    <div className="sp-scroll">
      {metaBacklog && chunks.length > 0 && (
        <section className="sp-sec">
          <div className="sp-backlog-strip">
            <div className="sp-row-top">
              <span className="sp-tier-badge is-l0">L0</span>
              <span className="sp-row-title">{metaBacklog.objective || metaBacklog.goalId || 'Meta Backlog'}</span>
              <span className="sp-chip tone-info mono tnum">E{metaBacklog.metaEpoch ?? 0}</span>
            </div>
            <div className="sp-row-meta mono tnum">
              <span>分片 {doneChunks}/{chunks.length}</span>
              {oracles.length > 0 && <span> · Oracle {passedOracles}/{oracles.length}</span>}
              {policy?.ponytailLevel && <span> · ponytail:{policy.ponytailLevel}</span>}
            </div>
          </div>
        </section>
      )}

      {attentionThreads.length > 0 && (
        <section className="sp-sec sp-alert-sec">
          <div className="sp-sec-head">
            <span className="sp-sec-title tone-danger">
              <AlertCircle size={12} /> 需你处理 ({attentionThreads.length})
            </span>
            <button
              type="button"
              className="sp-link"
              onClick={() =>
                onOpenWorkbench({
                  threadId: attentionThreads[0]?.id || null,
                  worktreePath: attentionThreads[0]?.worktreePath || null
                })
              }
            >
              大屏处理 <ArrowUpRight size={11} />
            </button>
          </div>
          <div className="sp-list">
            {attentionThreads.slice(0, 4).map((t: any) => (
              <button
                key={t.id}
                type="button"
                className="sp-row is-danger"
                onClick={() => onOpenWorkbench({ threadId: t.id, worktreePath: t.worktreePath || null })}
              >
                <div className="sp-row-top">
                  <span className="sp-row-title">{t.title || '待决工单'}</span>
                  <span className="sp-chip tone-danger">{t.stage?.label || '待处理'}</span>
                </div>
                {t.attention?.question && (
                  <div className="sp-row-sub sp-clamp-2" title={t.attention.question}>
                    {t.attention.question}
                  </div>
                )}
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="sp-sec">
        <div className="sp-sec-head">
          <span className="sp-sec-title">快捷发单</span>
          <span className="sp-ws-tag" title={wsName}>{wsName}</span>
        </div>
        <div className="sp-composer">
          <textarea
            className="sp-textarea"
            rows={3}
            placeholder="描述目标（⌘↵ 新建工单并派发）…"
            value={draft}
            disabled={sending}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                onSendQuickTask()
              }
            }}
          />
          <div className="sp-composer-foot">
            <span className="sp-meta-txt">
              {CONFIRM_LABELS[policy.confirmBeforeDispatch] || '改码确认'} · {MODE_LABELS[policy.learningMode] || '确认预填'}
            </span>
            <button
              type="button"
              className="sp-send-btn"
              disabled={sending || !draft.trim()}
              onClick={onSendQuickTask}
              title={sending ? '派发中…' : '立即新建工单并派发 (⌘↵)'}
              aria-label={sending ? '派发中' : '发单'}
            >
              <ArrowUp size={14} strokeWidth={2.25} />
            </button>
          </div>
        </div>
      </section>

      <section className="sp-sec sp-sec--div">
        <div className="sp-sec-head">
          <span className="sp-sec-title">工单动态 ({runningThreads.length} 运行中)</span>
          <button type="button" className="sp-link" onClick={() => onOpenWorkbench()}>
            全部 <ArrowUpRight size={11} />
          </button>
        </div>
        {threads.length === 0 ? (
          <div className="sp-inline-empty">暂无工单，在上方输入目标即可开始。</div>
        ) : (
          <div className="sp-list">
            {threads.slice(0, 8).map((t: any) => (
              <button
                key={t.id}
                type="button"
                className="sp-row"
                onClick={() => onOpenWorkbench({ threadId: t.id, worktreePath: t.worktreePath || null })}
              >
                <div className="sp-row-top">
                  <span
                    className={`fd-live-dot ${t.stage?.group === 'person' ? 'tone-danger' : t.running || t.stage?.group === 'working' ? 'tone-accent is-pulse' : t.stage?.tone === 'neutral' ? 'tone-neutral' : 'tone-ok'}`}
                  />
                  <span className="sp-row-title">{t.title || '新协作对话'}</span>
                  <span className={`sp-chip ${t.running ? 'tone-accent' : t.stage?.group === 'person' ? 'tone-danger' : ''}`}>
                    {t.stage?.label || (t.running ? '运行中' : '就绪')}
                  </span>
                </div>
                <div className="sp-row-meta tnum">
                  {[t.worktreeName || wsName, `${Math.ceil((t.messageCount || 0) / 2)} 轮`].filter(Boolean).join(' · ')}
                </div>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
