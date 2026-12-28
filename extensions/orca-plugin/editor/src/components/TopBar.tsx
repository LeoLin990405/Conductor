import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  BookOpen,
  Check,
  ChevronDown,
  FolderGit2,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { formatRelativeTime } from '../../../ui-shared/ipc'
import { SuperAgentLogo } from '../../../ui-shared/SuperAgentLogo'
import { SupervisorSnapshot } from '../lib/types'

export type WorkbenchView = 'chat' | 'overview' | 'execution'

function normalizePathKey(p: string | null | undefined): string {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function deriveProjectGroupLabel(t: any): string {
  const wp = normalizePathKey(t?.worktreePath)
  const wn = String(t?.worktreeName || '').trim()
  if (wn.includes(' · ')) {
    const head = wn.split(' · ')[0].trim()
    if (head) return head
  }
  if (wp) {
    const segs = wp.split('/').filter(Boolean)
    const last = segs.at(-1) || ''
    if (/^(main|master)$/i.test(last) && segs.length >= 2) return segs.at(-2) || last
    if (last) return last
  }
  return wn || '未归类工作区'
}

interface TopBarProps {
  snap: SupervisorSnapshot
  view: WorkbenchView
  onViewChange: (v: WorkbenchView) => void
  activeThreadId: string | null
  currentWorkspacePath?: string | null
  onSelectThread: (id: string) => void
  onNewThread: () => void
  onDeleteThread: (id: string) => void
  onRenameThread?: (id: string, title: string) => void
  onOpenSkillHub?: () => void
  onOpenMemory: (tab?: 'thread' | 'artifacts' | 'events' | 'memfw') => void
  onSavePolicy?: (patch: Record<string, any>) => Promise<void> | void
  showRail: boolean
  onToggleRail: () => void
  refreshing: boolean
  onRefresh: () => void
}

export function TopBar({
  snap,
  view,
  onViewChange,
  activeThreadId,
  currentWorkspacePath = null,
  onSelectThread,
  onNewThread,
  onDeleteThread,
  onRenameThread,
  onOpenSkillHub,
  onOpenMemory,
  onSavePolicy,
  showRail,
  onToggleRail,
  refreshing,
  onRefresh
}: TopBarProps) {
  const [threadMenuOpen, setThreadMenuOpen] = useState(false)
  const [threadScope, setThreadScope] = useState<'all' | 'project'>('all')
  const [threadQuery, setThreadQuery] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const threads = snap.threads || []
  const activeThread = snap.activeThread || null
  const curWsNorm = normalizePathKey(currentWorkspacePath || snap.focusedWorkspace?.path || '')
  const curProjectLabel = curWsNorm ? deriveProjectGroupLabel({ worktreePath: curWsNorm }) : ''

  const currentProjectThreads = useMemo(() => {
    if (!curWsNorm) return []
    return threads.filter((t: any) => {
      const tp = normalizePathKey(t?.worktreePath)
      if (tp && tp === curWsNorm) return true
      return Boolean(curProjectLabel && deriveProjectGroupLabel(t).toLowerCase() === curProjectLabel.toLowerCase())
    })
  }, [threads, curWsNorm, curProjectLabel])

  const groupedThreads = useMemo(() => {
    const q = threadQuery.trim().toLowerCase()
    const base = threadScope === 'project' && curWsNorm ? currentProjectThreads : threads
    const filtered = q
      ? base.filter((t: any) =>
          [t.title, t.worktreeName, t.worktreePath, t.id, deriveProjectGroupLabel(t)]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(q)
        )
      : base
    const groups = new Map<string, { label: string; isCurrent: boolean; items: any[] }>()
    for (const t of filtered) {
      const label = deriveProjectGroupLabel(t)
      const tp = normalizePathKey(t?.worktreePath)
      const isCurrent = Boolean(
        curWsNorm && ((tp && tp === curWsNorm) || (curProjectLabel && label.toLowerCase() === curProjectLabel.toLowerCase()))
      )
      const key = label.toLowerCase()
      let g = groups.get(key)
      if (!g) {
        g = { label, isCurrent, items: [] }
        groups.set(key, g)
      } else if (isCurrent) {
        g.isCurrent = true
      }
      g.items.push(t)
    }
    return Array.from(groups.values()).sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return Number(b.items[0]?.updatedAt || 0) - Number(a.items[0]?.updatedAt || 0)
    })
  }, [threads, currentProjectThreads, threadScope, threadQuery, curWsNorm, curProjectLabel])

  const activeJobsCount = (snap.activeJobs || []).length
  const ov = snap.overview || {}
  const attCount = Number(ov.attentionCount || 0)
  const workingCount = Number(ov.workingCount || 0)
  const memBytes = Number(snap.activeMemory?.bytes || 0)
  const memLabel = memBytes >= 1024 ? `${(memBytes / 1024).toFixed(1)}KB` : memBytes > 0 ? `${memBytes}B` : ''
  const roster = (snap.roster || []).filter((a: any) => a.available)
  const readyCount = roster.filter((a: any) => !a.depleted).length

  // v15/v16 Meta Backlog live progress strip
  const backlog = snap.metaBacklog || null
  const chunks = backlog?.chunks || []
  const totalChunks = chunks.length
  const doneChunks = chunks.filter((c) => c.status === 'done' || c.status === 'committed').length
  const blockedChunks = chunks.filter((c) => c.status === 'blocked' || c.status === 'failed').length
  const chunkPct = totalChunks > 0 ? Math.round((doneChunks / totalChunks) * 100) : 0
  const oracles = backlog?.oracles || []
  const oraclePassed = oracles.filter((o) => o.status === 'pass').length
  const oracleFailed = oracles.some((o) => o.status === 'fail')
  const oracleAllPass = oracles.length > 0 && oraclePassed === oracles.length
  const ponytailRaw = String(snap.policy?.ponytailLevel || 'full').toLowerCase()
  const ponytailLevel = ponytailRaw === 'lite' || ponytailRaw === 'ultra' ? ponytailRaw : 'full'

  useEffect(() => {
    setConfirmDelete(false)
    setRenaming(false)
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }, [activeThreadId, activeThread?.id])

  useEffect(() => () => { if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current) }, [])

  const handleDeleteClick = () => {
    if (!activeThread?.id) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = setTimeout(() => {
        setConfirmDelete(false)
        confirmTimerRef.current = null
      }, 3200)
      return
    }
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
    setConfirmDelete(false)
    onDeleteThread(activeThread.id)
  }

  return (
    <header className="fd-topbar">
      <div className="fd-topbar-left">
        <div className="fd-brand">
          <SuperAgentLogo size={16} className="fd-brand-icon" />
          <span className="fd-brand-name">Super-Agent</span>
        </div>

        <nav className="fd-seg" aria-label="视图切换">
          <button type="button" className={`fd-seg-btn${view === 'chat' ? ' is-active' : ''}`} onClick={() => onViewChange('chat')}>
            <MessageSquare size={12} />
            <span>对话</span>
          </button>
          <button type="button" className={`fd-seg-btn${view === 'overview' ? ' is-active' : ''}`} onClick={() => onViewChange('overview')}>
            <LayoutDashboard size={12} />
            <span>总览</span>
            {attCount > 0 && <span className="fd-pill-badge tone-danger tnum">{attCount}</span>}
          </button>
          <button type="button" className={`fd-seg-btn${view === 'execution' ? ' is-active' : ''}`} onClick={() => onViewChange('execution')}>
            <ListChecks size={12} />
            <span>工单</span>
            {workingCount > 0 && <span className="fd-pill-badge tone-accent tnum">{workingCount}</span>}
          </button>
        </nav>

        {view === 'chat' && (
          <div className="fd-thread-bar">
            {renaming && activeThread?.id ? (
              <form
                className="fd-rename-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  const next = renameDraft.trim()
                  if (next && onRenameThread) onRenameThread(activeThread.id, next)
                  setRenaming(false)
                }}
              >
                <input
                  type="text"
                  className="fd-rename-input"
                  value={renameDraft}
                  autoFocus
                  maxLength={64}
                  placeholder="输入新对话标题…"
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setRenaming(false)
                    }
                  }}
                />
                <button type="submit" className="fd-icon-btn" title="保存标题"><Check size={12} /></button>
                <button type="button" className="fd-icon-btn" title="取消" onClick={() => setRenaming(false)}><X size={12} /></button>
              </form>
            ) : (
              <Popover.Root open={threadMenuOpen} onOpenChange={setThreadMenuOpen}>
                <Popover.Trigger asChild>
                  <button type="button" className="fd-thread-trigger" title="切换或管理协作工单">
                    <span className="fd-thread-title">{activeThread?.title || '新协作对话'}</span>
                    {activeThread?.worktreeName && (
                      <span className="fd-repo-tag" title={activeThread.worktreeName}>
                        <FolderGit2 size={11} />
                        <span className="fd-repo-tag-text">{activeThread.worktreeName}</span>
                      </span>
                    )}
                    <ChevronDown size={12} className="fd-muted-icon" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content className="fd-popover fd-thread-popover" align="start" sideOffset={6}>
                    <div className="fd-popover-head">
                      <div className="fd-thread-scope-tabs" role="tablist" aria-label="工单项目筛选">
                        <button
                          type="button"
                          className={`fd-thread-scope-btn${threadScope === 'all' ? ' is-active' : ''}`}
                          onClick={() => setThreadScope('all')}
                        >
                          全部 ({threads.length})
                        </button>
                        {curWsNorm && (
                          <button
                            type="button"
                            className={`fd-thread-scope-btn${threadScope === 'project' ? ' is-active' : ''}`}
                            onClick={() => setThreadScope('project')}
                          >
                            本项目 ({currentProjectThreads.length})
                          </button>
                        )}
                      </div>
                      <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => { setThreadMenuOpen(false); onNewThread() }}>
                        <Plus size={12} />
                        <span>新建</span>
                      </button>
                    </div>
                    <div className="fd-thread-search-wrap">
                      <Search size={12} className="fd-muted-icon" />
                      <input
                        type="text"
                        className="fd-thread-search-input"
                        placeholder="搜项目 / 分支 / 对话标题…"
                        value={threadQuery}
                        onChange={(e) => setThreadQuery(e.target.value)}
                      />
                    </div>
                    <div className="fd-thread-menu-list">
                      {groupedThreads.length === 0 ? (
                        <div className="fd-thread-menu-empty">{threadQuery ? '没有匹配的工单' : '暂无历史对话'}</div>
                      ) : (
                        groupedThreads.map((grp) => (
                          <div key={grp.label} className="fd-thread-group">
                            <div className="fd-thread-group-head">
                              <FolderGit2 size={11} />
                              <span className="fd-thread-group-name">{grp.label}</span>
                              {grp.isCurrent && <span className="fd-thread-group-cur">当前项目</span>}
                              <span className="fd-thread-group-cnt tnum">{grp.items.length}</span>
                            </div>
                            {grp.items.map((t) => {
                              const isCur = t.id === (activeThreadId || activeThread?.id)
                              const isAtt = t.stage?.group === 'person'
                              const isWork = t.running || t.stage?.group === 'working'
                              const rel = formatRelativeTime(t.updatedAt)
                              return (
                                <button
                                  key={t.id}
                                  type="button"
                                  className={`fd-thread-menu-item${isCur ? ' is-active' : ''}`}
                                  onClick={() => { setThreadMenuOpen(false); onSelectThread(t.id) }}
                                >
                                  <span className={`fd-live-dot ${isAtt ? 'tone-danger' : isWork ? 'tone-accent is-pulse' : 'tone-ok'}`} />
                                  <div className="fd-thread-menu-body">
                                    <div className="fd-thread-menu-title">{t.title || '新协作对话'}</div>
                                    <div className="fd-thread-menu-sub">
                                      <span className="fd-thread-menu-wt">{t.worktreeName || grp.label}</span>
                                      <span className="tnum">{Math.ceil((t.messageCount || 0) / 2)} 轮{rel ? ` · ${rel}` : ''}</span>
                                    </div>
                                  </div>
                                </button>
                              )
                            })}
                          </div>
                        ))
                      )}
                    </div>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            )}

            {activeThread?.id && onRenameThread && !renaming && (
              <button
                type="button"
                className="fd-icon-btn"
                onClick={() => { setRenameDraft(activeThread.title || ''); setRenaming(true) }}
                title="重命名当前对话"
              >
                <Pencil size={12} />
              </button>
            )}
            <button type="button" className="fd-icon-btn" onClick={onNewThread} title="新建协作对话">
              <Plus size={13} />
            </button>
            {activeThread && (activeThread.messages?.length || 0) > 0 && (
              <button
                type="button"
                className={`fd-icon-btn${confirmDelete ? ' is-danger' : ''}`}
                onClick={handleDeleteClick}
                title={confirmDelete ? '再点一次确认删除本对话' : '删除当前对话'}
              >
                <Trash2 size={13} />
                {confirmDelete && <span>确认删？</span>}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="fd-topbar-right">
        {view === 'chat' && backlog && backlog.status === 'active' && (totalChunks > 0 || backlog.objective) && (
          <div
            className="fd-backlog-strip"
            title={`${backlog.objective || backlog.goalId || 'Meta Backlog'} · Epoch ${backlog.metaEpoch ?? 0}`}
          >
            <div className="fd-backlog-meta tnum">
              <span>进度 {doneChunks}/{totalChunks}</span>
            </div>
            <div className="fd-backlog-meter" aria-label={`目标进度 ${doneChunks}/${totalChunks}`}>
              <div
                className={`fd-backlog-meter-fill${blockedChunks > 0 ? ' is-blocked' : totalChunks > 0 && doneChunks === totalChunks ? ' is-done' : ''}`}
                style={{ width: `${chunkPct}%` }}
              />
            </div>
            {oracles.length > 0 && (
              <span className={`fd-oracle-badge tnum ${oracleFailed ? 'is-fail' : oracleAllPass ? 'is-pass' : 'is-pending'}`}>
                Oracle {oraclePassed}/{oracles.length}
              </span>
            )}
          </div>
        )}

        {(snap.policy?.ponytailLevel || backlog) && (
          <Popover.Root>
            <Popover.Trigger asChild>
              <button
                type="button"
                className={`fd-ponytail-pill is-${ponytailLevel}`}
                title={`Ponytail 极简纪律等级：${ponytailLevel}（点击切换）`}
                aria-label={`切换 Ponytail 等级（当前 ${ponytailLevel}）`}
              >
                {ponytailLevel}
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content className="fd-popover fd-ponytail-popover" align="end" sideOffset={6}>
                <div className="fd-popover-head">
                  <span className="fd-rail-section-title">Ponytail 极简纪律</span>
                </div>
                {([
                  ['lite', '基础精简 · 减少冗余注释与抽象'],
                  ['full', '标准严格 · 最小改动 + YAGNI 优先'],
                  ['ultra', '极致克制 · 非必要不加新文件/依赖']
                ] as const).map(([lvl, desc]) => (
                  <button
                    key={lvl}
                    type="button"
                    className={`fd-ponytail-opt${ponytailLevel === lvl ? ' is-active' : ''}`}
                    onClick={() => { if (ponytailLevel !== lvl) void onSavePolicy?.({ ponytailLevel: lvl }) }}
                  >
                    <div className="fd-ponytail-opt-body">
                      <span className="fd-ponytail-opt-name">{lvl}</span>
                      <span className="fd-ponytail-opt-desc">{desc}</span>
                    </div>
                    {ponytailLevel === lvl && <Check size={12} />}
                  </button>
                ))}
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        )}

        <button type="button" className="fd-topbar-ghost" onClick={() => onOpenSkillHub?.()} title="管理 Skill Hub 技能冷仓">
          <Sparkles size={13} />
          <span>技能</span>
        </button>

        <button type="button" className="fd-topbar-ghost" onClick={() => onOpenMemory('thread')} title="查看与编辑工作记忆、事件库、memfw">
          <BookOpen size={13} />
          <span>记忆</span>
          {memLabel && <span className="fd-subtle-meta tnum">{memLabel}</span>}
        </button>

        <button type="button" className={`fd-topbar-ghost${showRail ? ' is-active' : ''}`} onClick={onToggleRail} title="展开 / 收起右侧侧栏 (⌘.)">
          {activeJobsCount > 0 ? <span className="fd-live-dot tone-warn is-pulse" /> : <PanelRight size={13} />}
          <span>{activeJobsCount > 0 ? `任务 ${activeJobsCount}` : `池 ${readyCount}/${roster.length}`}</span>
        </button>

        <button type="button" className="fd-icon-btn" onClick={onRefresh} disabled={refreshing} title="刷新状态与额度">
          <RefreshCw size={13} className={refreshing ? 'fd-spin' : ''} />
        </button>
      </div>
    </header>
  )
}
