import React, { useEffect, useMemo, useState } from 'react'
import { Archive, ArrowUpRight, Check, FolderGit2, Loader2, RotateCcw, ShieldAlert, Sparkles } from 'lucide-react'
import { formatElapsed, formatRelativeTime } from '../../../ui-shared/ipc'
import { AgentBadge } from '../../../ui-shared/VendorIcon'
import { supervisorApi } from '../lib/supervisorApi'
import { SupervisorSnapshot, ThreadSummary, ThreadTidyPlan } from '../lib/types'
import { ThreadTidyCard, ThreadTidyProgress } from './ThreadTidyCard'

function normalizePathKey(p: string | null | undefined): string {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function deriveProjectLabel(t: { worktreePath?: string | null; worktreeName?: string | null }): string {
  const wn = String(t?.worktreeName || '').trim()
  if (wn.includes(' · ')) {
    const head = wn.split(' · ')[0].trim()
    if (head) return head
  }
  const wp = normalizePathKey(t?.worktreePath)
  if (wp) {
    const segs = wp.split('/').filter(Boolean)
    const last = segs.at(-1) || ''
    if (/^(main|master)$/i.test(last) && segs.length >= 2) {
      return segs.at(-2) || last
    }
    if (last) return last
  }
  return wn || '未归类工作区'
}

function threadBelongsToProject(
  t: { worktreePath?: string | null; worktreeName?: string | null },
  curWsNorm: string,
  curProjectLabel: string
): boolean {
  if (!curWsNorm) return false
  const tp = normalizePathKey(t?.worktreePath)
  if (tp && tp === curWsNorm) return true
  return Boolean(curProjectLabel && deriveProjectLabel(t).toLowerCase() === curProjectLabel.toLowerCase())
}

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
  currentWorkspacePath = null,
  onSelectThread,
  onJumpExecution,
  onAcknowledgeThread
}: {
  snap: SupervisorSnapshot
  currentWorkspacePath?: string | null
  onSelectThread: (id: string) => void
  onJumpExecution?: (filter: 'all' | 'person' | 'working' | 'idle') => void
  onAcknowledgeThread?: (id: string) => void
}) {
  const [scope, setScope] = useState<'all' | 'project'>('all')
  const ov = snap.overview || {}
  const allThreads = snap.threads || []
  const curWsNorm = normalizePathKey(currentWorkspacePath || snap.focusedWorkspace?.path || '')
  const curProjectLabel = curWsNorm ? deriveProjectLabel({ worktreePath: curWsNorm }) : ''

  const projectThreads = useMemo(
    () => (curWsNorm ? allThreads.filter((t) => threadBelongsToProject(t, curWsNorm, curProjectLabel)) : allThreads),
    [allThreads, curWsNorm, curProjectLabel]
  )
  const threads = scope === 'project' && curWsNorm ? projectThreads : allThreads

  const needsPerson = threads.filter((t) => t.stage?.group === 'person')
  const working = threads.filter((t) => t.running || t.stage?.group === 'working')
  const restThreads = threads.filter(
    (t) => t.stage?.group !== 'person' && !(t.running || t.stage?.group === 'working')
  )
  const activeWorkers = (ov.activeWorkers || []).filter((w: any) =>
    scope === 'project' && curWsNorm ? threads.some((t) => t.id === w.threadId) : true
  )

  const groupedRest = useMemo(() => {
    const map = new Map<string, { label: string; isCurrent: boolean; items: ThreadSummary[] }>()
    for (const t of restThreads) {
      const label = deriveProjectLabel(t)
      const isCurrent = threadBelongsToProject(t, curWsNorm, curProjectLabel)
      const key = label.toLowerCase()
      let g = map.get(key)
      if (!g) {
        g = { label, isCurrent, items: [] }
        map.set(key, g)
      } else if (isCurrent) {
        g.isCurrent = true
      }
      g.items.push(t)
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return Number(b.items[0]?.updatedAt || 0) - Number(a.items[0]?.updatedAt || 0)
    })
  }, [restThreads, curWsNorm, curProjectLabel])

  return (
    <div className="fd-board-scroll">
      <div className="fd-board-inner">
        {curWsNorm && (
          <div className="fd-board-scope-bar">
            <div className="fd-seg">
              <button
                type="button"
                className={`fd-seg-btn${scope === 'all' ? ' is-active' : ''}`}
                onClick={() => setScope('all')}
              >
                全部项目 ({allThreads.length})
              </button>
              <button
                type="button"
                className={`fd-seg-btn${scope === 'project' ? ' is-active' : ''}`}
                onClick={() => setScope('project')}
              >
                仅 {curProjectLabel || '当前项目'} ({projectThreads.length})
              </button>
            </div>
          </div>
        )}

        <div className="fd-kpi-row">
          <button
            type="button"
            className="fd-kpi-card is-clickable"
            onClick={() => onJumpExecution?.('person')}
            title="点击查看所有待拍板或审阅工单"
          >
            <div className="fd-kpi-label">需你拍板 / 审阅</div>
            <div className={`fd-kpi-val tnum ${needsPerson.length > 0 ? 'tone-danger' : ''}`}>
              {needsPerson.length}
            </div>
          </button>
          <button
            type="button"
            className="fd-kpi-card is-clickable"
            onClick={() => onJumpExecution?.('working')}
            title="点击查看运行中工单"
          >
            <div className="fd-kpi-label">运行中工单</div>
            <div className="fd-kpi-val tnum tone-accent">{working.length}</div>
          </button>
          <div className="fd-kpi-card">
            <div className="fd-kpi-label">24h Worker 派发</div>
            <div className="fd-kpi-val tnum">{ov.last24h?.workerCalls || 0}</div>
          </div>
          <button
            type="button"
            className="fd-kpi-card is-clickable"
            onClick={() => onJumpExecution?.('all')}
            title="点击查看全部工单"
          >
            <div className="fd-kpi-label">总工单数</div>
            <div className="fd-kpi-val tnum">{threads.length}</div>
          </button>
        </div>

        <section className="fd-board-sec">
          <h2 className="fd-board-title">需你介入 ({needsPerson.length})</h2>
          {needsPerson.length === 0 ? (
            <div className="fd-rail-empty">当前没有阻塞或待拍板的工单。</div>
          ) : (
            <div className="fd-board-list">
              {needsPerson.map((t) => {
                const canAck = t.stage?.code === 'blocked' || t.stage?.code === 'needs_review'
                return (
                  <div key={t.id} className="fd-board-row is-danger" onClick={() => onSelectThread(t.id)} role="button" tabIndex={0}>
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
                    {canAck && onAcknowledgeThread && (
                      <button
                        type="button"
                        className="fd-btn-ghost fd-btn-xs"
                        title="清除此条红点提醒（不删除对话）"
                        onClick={(e) => {
                          e.stopPropagation()
                          onAcknowledgeThread(t.id)
                        }}
                      >
                        <Check size={11} />
                        <span>已知悉</span>
                      </button>
                    )}
                    <span className="fd-status-pill tone-danger">{t.stage?.label || '需拍板'}</span>
                    <ArrowUpRight size={13} className="fd-muted-icon" />
                  </div>
                )
              })}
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
          {groupedRest.length === 0 ? (
            <div className="fd-rail-empty">暂无其他空闲或待追问工单。</div>
          ) : (
            <div className="fd-board-groups">
              {groupedRest.map((grp) => (
                <div key={grp.label} className="fd-board-group">
                  <div className="fd-board-group-head">
                    <FolderGit2 size={12} />
                    <span>{grp.label}</span>
                    {grp.isCurrent && <span className="fd-thread-group-cur">当前项目</span>}
                    <span className="fd-thread-group-cnt tnum">{grp.items.length}</span>
                  </div>
                  <div className="fd-board-list">
                    {grp.items.map((t) => (
                      <button key={t.id} type="button" className="fd-board-row" onClick={() => onSelectThread(t.id)}>
                        <span className={`fd-live-dot ${t.stage?.tone === 'neutral' ? 'tone-neutral' : 'tone-ok'}`} />
                        <div className="fd-board-row-body">
                          <div className="fd-board-row-title">{t.title || '新协作对话'}</div>
                          <div className="fd-board-row-sub">
                            <FolderGit2 size={11} />
                            <span className="fd-board-row-tag">{t.worktreeName || grp.label}</span>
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
                </div>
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
  currentWorkspacePath = null,
  initialFilter = 'all',
  onSelectThread,
  onQuickDispatch,
  onAcknowledgeThread,
  onSnapshotUpdate,
  onToast
}: {
  snap: SupervisorSnapshot
  currentWorkspacePath?: string | null
  initialFilter?: 'all' | 'person' | 'working' | 'idle' | 'archived'
  onSelectThread: (id: string) => void
  onQuickDispatch?: (text: string) => Promise<void> | void
  onAcknowledgeThread?: (id: string) => void
  onSnapshotUpdate?: (next: SupervisorSnapshot) => void
  onToast?: (msg: string) => void
}) {
  const [filter, setFilter] = useState<'all' | 'person' | 'working' | 'idle' | 'archived'>(initialFilter)
  const [scope, setScope] = useState<'all' | 'project'>('all')
  const [query, setQuery] = useState('')
  const [ticketDraft, setTicketDraft] = useState('')
  const [ticketMode, setTicketMode] = useState<'auto' | 'plan' | 'build' | 'review'>('auto')
  const [dispatching, setDispatching] = useState(false)
  const [tidyOpen, setTidyOpen] = useState(false)
  const [tidyLoading, setTidyLoading] = useState(false)
  const [tidyApplying, setTidyApplying] = useState(false)
  const [tidyProgress, setTidyProgress] = useState<ThreadTidyProgress | null>(null)
  const [tidyError, setTidyError] = useState<string | null>(null)
  const [tidyPlan, setTidyPlan] = useState<ThreadTidyPlan | null>(null)
  const allThreads: ThreadSummary[] = snap.threads || []
  const curWsNorm = normalizePathKey(currentWorkspacePath || snap.focusedWorkspace?.path || '')
  const curProjectLabel = curWsNorm ? deriveProjectLabel({ worktreePath: curWsNorm }) : ''

  useEffect(() => {
    setFilter(initialFilter)
  }, [initialFilter])

  const projectThreads = useMemo(
    () => (curWsNorm ? allThreads.filter((t) => threadBelongsToProject(t, curWsNorm, curProjectLabel)) : allThreads),
    [allThreads, curWsNorm, curProjectLabel]
  )
  const scopedThreads = scope === 'project' && curWsNorm ? projectThreads : allThreads
  const activeThreads = scopedThreads.filter((t) => !t.lifecycleStatus || t.lifecycleStatus === 'active')
  const archivedThreads = scopedThreads.filter((t) => t.lifecycleStatus === 'archived' || t.lifecycleStatus === 'superseded')
  const countPerson = activeThreads.filter((t) => t.stage?.group === 'person').length
  const countWorking = activeThreads.filter((t) => t.running || t.stage?.group === 'working').length
  const countIdle = Math.max(0, activeThreads.length - countPerson - countWorking)

  const refreshTidy = async () => {
    setTidyOpen(true)
    setTidyLoading(true)
    setTidyError(null)
    try {
      const res = await supervisorApi.planThreadTidy()
      if (res?.ok) {
        setTidyPlan(res)
      } else {
        setTidyPlan(null)
        setTidyError(String(res?.error || '后端返回异常'))
      }
    } catch (err: any) {
      const msg = String(err?.message || err || '请求超时')
      setTidyPlan(null)
      setTidyError(msg)
      onToast?.(`生成整理建议失败：${msg}`)
    } finally {
      setTidyLoading(false)
    }
  }

  useEffect(() => {
    if (!tidyOpen && !tidyApplying && !tidyProgress?.active) return
    let stopped = false
    const poll = async () => {
      try {
        const st = await supervisorApi.getThreadTidyStatus()
        if (stopped || !st?.status) return
        setTidyProgress(st.status)
        if (st.snapshot) onSnapshotUpdate?.(st.snapshot)
        if (!st.status.active && tidyApplying) {
          setTidyApplying(false)
          if (st.status.phase === 'error') {
            setTidyError(st.status.lastMessage || '归拢失败')
            onToast?.(`执行归拢失败：${st.status.lastMessage || '未知错误'}`)
          } else if (st.status.phase === 'done') {
            const a = st.status.applied || {}
            onToast?.(`已归拢：合并经验 ${a.superseded || 0} 条 · 归档 ${a.archived || 0} 条 · 清理空壳 ${a.discarded || 0} 条`)
            setTidyPlan(null)
            setTidyOpen(false)
          }
        }
      } catch {
        // transient poll error ignored while batch runs
      }
    }
    if (!tidyApplying && !tidyProgress?.active) {
      void poll()
      return () => { stopped = true }
    }
    const timer = window.setInterval(() => void poll(), 1200)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [tidyOpen, tidyApplying, tidyProgress?.active])

  const handleApplyTidy = async (actions: Array<{ threadId: string; action: string; targetThreadId?: string | null }>) => {
    setTidyApplying(true)
    setTidyError(null)
    try {
      const res = await supervisorApi.applyThreadTidy(actions, true)
      if (res?.status) setTidyProgress(res.status)
      if (res?.snapshot) onSnapshotUpdate?.(res.snapshot)
      if (res?.alreadyRunning) {
        onToast?.('已有归拢任务正在后台运行，已为你接上实时进度')
        return
      }
      if (!res?.started && res?.ok) {
        const a = (res as any)?.applied || {}
        onToast?.(`已归拢：合并经验 ${a.superseded || 0} 条 · 归档 ${a.archived || 0} 条 · 清理空壳 ${a.discarded || 0} 条`)
        setTidyApplying(false)
        setTidyOpen(false)
        setTidyPlan(null)
      }
    } catch (err: any) {
      setTidyApplying(false)
      const msg = String(err?.message || err || '请求失败')
      setTidyError(msg)
      onToast?.(`执行归拢失败：${msg}`)
    }
  }

  const handleRestore = async (threadId: string) => {
    try {
      const res = await supervisorApi.restoreThread(threadId)
      if (res?.snapshot) onSnapshotUpdate?.(res.snapshot)
      onToast?.('已恢复到活跃工单列表')
    } catch (err: any) {
      onToast?.(`恢复失败：${err?.message || err}`)
    }
  }

  const baseList = filter === 'archived' ? archivedThreads : activeThreads
  const filtered = baseList.filter((t) => {
    if (filter === 'person' && t.stage?.group !== 'person') return false
    if (filter === 'working' && !(t.running || t.stage?.group === 'working')) return false
    if (filter === 'idle' && (t.running || t.stage?.group === 'person' || t.stage?.group === 'working')) return false
    if (query.trim()) {
      const q = query.trim().toLowerCase()
      return `${t.title || ''} ${t.worktreeName || ''} ${t.worktreePath || ''} ${t.id || ''}`.toLowerCase().includes(q)
    }
    return true
  })

  const submitTicket = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = ticketDraft.trim()
    if (!clean || dispatching || !onQuickDispatch) return
    const prefix = ticketMode === 'plan' ? '/plan ' : ticketMode === 'review' ? '/review ' : ''
    const suffix = ticketMode === 'build' ? '\n（直接端到端实现并跑通测试验证）' : ''
    setDispatching(true)
    try {
      await onQuickDispatch(`${prefix}${clean}${suffix}`)
      setTicketDraft('')
    } finally {
      setDispatching(false)
    }
  }

  return (
    <div className="fd-board-scroll">
      <div className="fd-board-inner">
        {onQuickDispatch && (
          <form className="fd-ticket-dispatch-bar" onSubmit={submitTicket}>
            <select
              className="fd-ticket-mode-select"
              value={ticketMode}
              onChange={(e) => setTicketMode(e.target.value as any)}
              aria-label="工单类型"
            >
              <option value="auto">自动调度</option>
              <option value="build">直接实现</option>
              <option value="plan">只读规划</option>
              <option value="review">跨厂审查</option>
            </select>
            <input
              type="text"
              className="fd-ticket-dispatch-input"
              placeholder={curProjectLabel ? `给 ${curProjectLabel} 派发新工单（回车即开新对话执行）…` : '输入目标，一键新建并派发工单…'}
              value={ticketDraft}
              onChange={(e) => setTicketDraft(e.target.value)}
            />
            <button
              type="submit"
              className="fd-ticket-dispatch-btn"
              disabled={!ticketDraft.trim() || dispatching}
            >
              {dispatching ? <Loader2 size={12} className="fd-spin" /> : null}
              <span>派发工单</span>
            </button>
          </form>
        )}

        <div className="fd-exec-toolbar">
          <div className="fd-seg">
            {([
              ['all', `全部 ${activeThreads.length}`],
              ['person', `需介入 ${countPerson}`],
              ['working', `执行中 ${countWorking}`],
              ['idle', `空闲 ${countIdle}`],
              ['archived', `已归档 ${archivedThreads.length}`]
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
          {curWsNorm && (
            <div className="fd-seg">
              <button
                type="button"
                className={`fd-seg-btn${scope === 'all' ? ' is-active' : ''}`}
                onClick={() => setScope('all')}
              >
                全部项目
              </button>
              <button
                type="button"
                className={`fd-seg-btn${scope === 'project' ? ' is-active' : ''}`}
                onClick={() => setScope('project')}
              >
                仅 {curProjectLabel || '本项目'}
              </button>
            </div>
          )}
          <input
            type="text"
            className="fd-input fd-exec-search"
            placeholder="按标题、仓库或 ID 筛选…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="fd-btn-ghost fd-btn-xs fd-tidy-trigger"
            onClick={() => (tidyOpen ? setTidyOpen(false) : void refreshTidy())}
            title="调用本地决策模型识别旧工单，建议合并经验并归档"
          >
            <Sparkles size={12} />
            <span>整理建议</span>
          </button>
        </div>

        {tidyOpen && (
          <ThreadTidyCard
            plan={tidyPlan}
            loading={tidyLoading}
            applying={tidyApplying}
            progress={tidyProgress}
            error={tidyError}
            onRefresh={() => void refreshTidy()}
            onApply={(acts) => void handleApplyTidy(acts)}
            onClose={() => setTidyOpen(false)}
          />
        )}

        {filtered.length === 0 ? (
          <div className="fd-rail-empty">
            {filter === 'archived'
              ? '暂无已归档或已合并的历史工单。'
              : activeThreads.length === 0
                ? '暂无活跃工单。直接在上方输入目标即可一键派发。'
                : '当前筛选条件下无匹配工单。'}
          </div>
        ) : (
          <div className="fd-board-list">
            {filtered.map((t) => {
              const canAck = t.stage?.code === 'blocked' || t.stage?.code === 'needs_review'
              const isArchived = t.lifecycleStatus === 'archived' || t.lifecycleStatus === 'superseded'
              return (
                <div
                  key={t.id}
                  role="button"
                  tabIndex={0}
                  className="fd-board-row"
                  onClick={() => onSelectThread(t.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onSelectThread(t.id)
                    }
                  }}
                >
                  <span
                    className={`fd-live-dot ${isArchived ? 'tone-neutral' : t.stage?.group === 'person' ? 'tone-danger' : t.running || t.stage?.group === 'working' ? 'tone-accent is-pulse' : t.stage?.tone === 'neutral' ? 'tone-neutral' : 'tone-ok'}`}
                  />
                  <div className="fd-board-row-body">
                    <div className="fd-board-row-title">{t.title || '新协作对话'}</div>
                    <div className="fd-board-row-sub">
                      <FolderGit2 size={11} />
                      <span className="fd-board-row-tag">{t.worktreeName || '活跃工作区'}</span>
                      <span className="tnum">· {Math.ceil((t.messageCount || 0) / 2)} 轮</span>
                      <span>· {formatRelativeTime(t.updatedAt)}</span>
                      {Number(t.inheritedCount || 0) > 0 && <span className="fd-tidy-model-pill">继承 {t.inheritedCount} 条经验</span>}
                    </div>
                  </div>
                  {isArchived ? (
                    <>
                      <button
                        type="button"
                        className="fd-btn-ghost fd-btn-xs"
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleRestore(t.id)
                        }}
                      >
                        <RotateCcw size={11} />
                        <span>恢复</span>
                      </button>
                      <span className="fd-status-pill tone-neutral">
                        <Archive size={10} />
                        <span>{t.lifecycleStatus === 'superseded' ? '已合并' : '已归档'}</span>
                      </span>
                    </>
                  ) : (
                    <>
                      {canAck && onAcknowledgeThread && (
                        <button
                          type="button"
                          className="fd-btn-ghost fd-btn-xs"
                          title="清除此条红点提醒"
                          onClick={(e) => {
                            e.stopPropagation()
                            onAcknowledgeThread(t.id)
                          }}
                        >
                          <Check size={11} />
                          <span>已知悉</span>
                        </button>
                      )}
                      <span className={`fd-status-pill tone-${t.stage?.tone || 'neutral'}`}>{t.stage?.label || '就绪'}</span>
                    </>
                  )}
                  <ArrowUpRight size={13} className="fd-muted-icon" />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
