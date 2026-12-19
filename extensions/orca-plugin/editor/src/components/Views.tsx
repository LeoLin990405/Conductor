import React, { useEffect, useState } from 'react'
import { ArrowUpRight, FolderGit2, Loader2, ShieldAlert } from 'lucide-react'
import { formatElapsed, formatRelativeTime } from '../../../ui-shared/ipc'
import { AgentBadge } from '../../../ui-shared/VendorIcon'
import { SupervisorSnapshot, ThreadSummary } from '../lib/types'

function LiveElapsed({ startedAt }: { startedAt?: number | null }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!startedAt) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [startedAt])
  return <span className="fd-subtle-meta mono tnum">{formatElapsed(Math.max(0, now - Number(startedAt || now)))}</span>
}

export function OverviewView({
  snap,
  onSelectThread
}: {
  snap: SupervisorSnapshot
  onSelectThread: (id: string) => void
}) {
  const ov = snap.overview || {}
  const threads = snap.threads || []
  const needsPerson = threads.filter((t) => t.stage?.group === 'person')
  const working = threads.filter((t) => t.running || t.stage?.group === 'working')
  const restThreads = threads.filter(
    (t) => t.stage?.group !== 'person' && !(t.running || t.stage?.group === 'working')
  )
  const activeWorkers = ov.activeWorkers || []

  return (
    <div className="fd-board-scroll">
      <div className="fd-board-inner">
        <div className="fd-kpi-row">
          <div className="fd-kpi-card">
            <div className="fd-kpi-label">需你拍板 / 审阅</div>
            <div className={`fd-kpi-val tnum ${(ov.attentionCount || 0) > 0 ? 'tone-danger' : ''}`}>
              {ov.attentionCount || 0}
            </div>
          </div>
          <div className="fd-kpi-card">
            <div className="fd-kpi-label">运行中工单</div>
            <div className="fd-kpi-val tnum tone-accent">{ov.workingCount || 0}</div>
          </div>
          <div className="fd-kpi-card">
            <div className="fd-kpi-label">24h Worker 派发</div>
            <div className="fd-kpi-val tnum">{ov.last24h?.workerCalls || 0}</div>
          </div>
          <div className="fd-kpi-card">
            <div className="fd-kpi-label">总工单数</div>
            <div className="fd-kpi-val tnum">{threads.length}</div>
          </div>
        </div>

        <section className="fd-board-sec">
          <h2 className="fd-board-title">需你介入 ({needsPerson.length})</h2>
          {needsPerson.length === 0 ? (
            <div className="fd-rail-empty">当前没有阻塞或待拍板的工单。</div>
          ) : (
            <div className="fd-board-list">
              {needsPerson.map((t) => (
                <button key={t.id} type="button" className="fd-board-row is-danger" onClick={() => onSelectThread(t.id)}>
                  <ShieldAlert size={14} className="fd-danger-icon" />
                  <div className="fd-board-row-body">
                    <div className="fd-board-row-title">{t.title}</div>
                    <div className="fd-board-row-sub">
                      <span className="fd-board-row-tag">{t.worktreeName || '工作区'}</span>
                      {t.attention?.question && (
                        <span className="fd-board-row-tail" title={t.attention.question}>
                          · {t.attention.question}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="fd-status-pill tone-danger">{t.stage?.label || '需拍板'}</span>
                  <ArrowUpRight size={13} className="fd-muted-icon" />
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="fd-board-sec">
          <h2 className="fd-board-title">正在静默推进 ({activeWorkers.length || working.length})</h2>
          {activeWorkers.length === 0 && working.length === 0 ? (
            <div className="fd-rail-empty">当前没有正在后台运行的专业 Agent。</div>
          ) : (
            <div className="fd-board-list">
              {activeWorkers.map((w: any, i: number) => {
                const rawTail = String(w.progressTail || '').trim()
                const tailText = rawTail.length > 60 ? `…${rawTail.slice(-60)}` : rawTail
                return (
                  <button
                    key={`${w.threadId}-${w.pillKey}-${i}`}
                    type="button"
                    className="fd-board-row"
                    onClick={() => onSelectThread(w.threadId)}
                  >
                    <Loader2 size={14} className="fd-spin fd-accent-icon" />
                    <div className="fd-board-row-body">
                      <div className="fd-board-row-title">{w.title}</div>
                      <div className="fd-board-row-sub">
                        <span className="fd-board-row-tag">{w.threadTitle}</span>
                        {tailText && (
                          <span className="fd-board-row-tail mono" title={rawTail}>
                            · {tailText}
                          </span>
                        )}
                      </div>
                    </div>
                    <AgentBadge agentId={w.agentId} agentLabel={w.agentLabel} vendor={w.vendor} size={12} />
                    <LiveElapsed startedAt={w.startedAt} />
                  </button>
                )
              })}
              {activeWorkers.length === 0 &&
                working.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className="fd-board-row"
                    onClick={() => onSelectThread(t.id)}
                  >
                    <Loader2 size={14} className="fd-spin fd-accent-icon" />
                    <div className="fd-board-row-body">
                      <div className="fd-board-row-title">{t.title || '协作工单'}</div>
                      <div className="fd-board-row-sub">
                        <span className="fd-board-row-tag">{t.worktreeName || '工作区'}</span>
                        {t.stage?.actionHint && (
                          <span className="fd-board-row-tail" title={t.stage.actionHint}>
                            · {t.stage.actionHint}
                          </span>
                        )}
                      </div>
                    </div>
                    <span className="fd-status-pill tone-accent">{t.stage?.label || '调度中'}</span>
                    <ArrowUpRight size={13} className="fd-muted-icon" />
                  </button>
                ))}
            </div>
          )}
        </section>

        <section className="fd-board-sec">
          <h2 className="fd-board-title">已就绪 / 近期对话 ({restThreads.length})</h2>
          {restThreads.length === 0 ? (
            <div className="fd-rail-empty">暂无其他空闲或待追问工单。</div>
          ) : (
            <div className="fd-board-list">
              {restThreads.map((t) => (
                <button key={t.id} type="button" className="fd-board-row" onClick={() => onSelectThread(t.id)}>
                  <span className="fd-live-dot tone-ok" />
                  <div className="fd-board-row-body">
                    <div className="fd-board-row-title">{t.title || '新协作对话'}</div>
                    <div className="fd-board-row-sub">
                      <FolderGit2 size={11} />
                      <span className="fd-board-row-tag">{t.worktreeName || '活跃工作区'}</span>
                      <span className="tnum">· {Math.ceil((t.messageCount || 0) / 2)} 轮</span>
                      {t.updatedAt ? <span>· {formatRelativeTime(t.updatedAt)}</span> : null}
                    </div>
                  </div>
                  <span className={`fd-status-pill tone-${t.stage?.tone || 'neutral'}`}>
                    {t.stage?.label || '等待追问'}
                  </span>
                  <ArrowUpRight size={13} className="fd-muted-icon" />
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

export function ExecutionView({
  snap,
  onSelectThread
}: {
  snap: SupervisorSnapshot
  onSelectThread: (id: string) => void
}) {
  const [filter, setFilter] = useState<'all' | 'person' | 'working' | 'idle'>('all')
  const [query, setQuery] = useState('')
  const threads: ThreadSummary[] = snap.threads || []

  const filtered = threads.filter((t) => {
    if (filter === 'person' && t.stage?.group !== 'person') return false
    if (filter === 'working' && !(t.running || t.stage?.group === 'working')) return false
    if (filter === 'idle' && (t.running || t.stage?.group === 'person' || t.stage?.group === 'working')) return false
    if (query.trim()) {
      const q = query.trim().toLowerCase()
      return `${t.title || ''} ${t.worktreeName || ''} ${t.worktreePath || ''} ${t.id || ''}`.toLowerCase().includes(q)
    }
    return true
  })

  return (
    <div className="fd-board-scroll">
      <div className="fd-board-inner">
        <div className="fd-exec-toolbar">
          <div className="fd-seg">
            {([
              ['all', `全部 ${threads.length}`],
              ['person', '需介入'],
              ['working', '执行中'],
              ['idle', '空闲']
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`fd-seg-btn${filter === id ? ' is-active' : ''}`}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="fd-input fd-exec-search"
            placeholder="按标题或仓库筛选…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {filtered.length === 0 ? (
          <div className="fd-rail-empty">
            {threads.length === 0 ? '暂无协作工单。' : '当前筛选条件下无匹配工单。'}
          </div>
        ) : (
          <div className="fd-board-list">
            {filtered.map((t) => (
              <button key={t.id} type="button" className="fd-board-row" onClick={() => onSelectThread(t.id)}>
                <span
                  className={`fd-live-dot ${t.stage?.group === 'person' ? 'tone-danger' : t.running || t.stage?.group === 'working' ? 'tone-accent is-pulse' : 'tone-ok'}`}
                />
                <div className="fd-board-row-body">
                  <div className="fd-board-row-title">{t.title || '新协作对话'}</div>
                  <div className="fd-board-row-sub">
                    <FolderGit2 size={11} />
                    <span className="fd-board-row-tag">{t.worktreeName || '活跃工作区'}</span>
                    <span className="tnum">· {Math.ceil((t.messageCount || 0) / 2)} 轮</span>
                    <span>· {formatRelativeTime(t.updatedAt)}</span>
                  </div>
                </div>
                <span className={`fd-status-pill tone-${t.stage?.tone || 'neutral'}`}>{t.stage?.label || '就绪'}</span>
                <ArrowUpRight size={13} className="fd-muted-icon" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
