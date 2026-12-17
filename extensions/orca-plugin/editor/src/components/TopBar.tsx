import React, { useEffect, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  BookOpen,
  ChevronDown,
  FolderGit2,
  Layers,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  PanelRight,
  Plus,
  RefreshCw,
  Trash2
} from 'lucide-react'
import { SupervisorSnapshot } from '../lib/types'

export type WorkbenchView = 'chat' | 'overview' | 'execution'

interface TopBarProps {
  snap: SupervisorSnapshot
  view: WorkbenchView
  onViewChange: (v: WorkbenchView) => void
  activeThreadId: string | null
  onSelectThread: (id: string) => void
  onNewThread: () => void
  onDeleteThread: (id: string) => void
  onOpenMemory: (tab?: 'thread' | 'artifacts' | 'events' | 'memfw') => void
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
  onSelectThread,
  onNewThread,
  onDeleteThread,
  onOpenMemory,
  showRail,
  onToggleRail,
  refreshing,
  onRefresh
}: TopBarProps) {
  const [threadMenuOpen, setThreadMenuOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const threads = snap.threads || []
  const activeThread = snap.activeThread || null
  const activeJobsCount = (snap.activeJobs || []).length
  const ov = snap.overview || {}
  const attCount = Number(ov.attentionCount || 0)
  const workingCount = Number(ov.workingCount || 0)
  const memBytes = Number(snap.activeMemory?.bytes || 0)
  const memLabel = memBytes >= 1024 ? `${(memBytes / 1024).toFixed(1)}KB` : memBytes > 0 ? `${memBytes}B` : ''
  const roster = (snap.roster || []).filter((a: any) => a.available)
  const readyCount = roster.filter((a: any) => !a.depleted).length

  useEffect(() => {
    setConfirmDelete(false)
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }, [activeThreadId, activeThread?.id])

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
    }
  }, [])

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
          <Layers size={15} className="fd-brand-icon" />
          <span className="fd-brand-name">Super-Agent</span>
        </div>

        <nav className="fd-seg" aria-label="视图切换">
          <button
            type="button"
            className={`fd-seg-btn${view === 'chat' ? ' is-active' : ''}`}
            onClick={() => onViewChange('chat')}
          >
            <MessageSquare size={12} />
            <span>对话</span>
          </button>
          <button
            type="button"
            className={`fd-seg-btn${view === 'overview' ? ' is-active' : ''}`}
            onClick={() => onViewChange('overview')}
          >
            <LayoutDashboard size={12} />
            <span>总览</span>
            {attCount > 0 && <span className="fd-pill-badge tone-danger tnum">{attCount}</span>}
          </button>
          <button
            type="button"
            className={`fd-seg-btn${view === 'execution' ? ' is-active' : ''}`}
            onClick={() => onViewChange('execution')}
          >
            <ListChecks size={12} />
            <span>工单</span>
            {workingCount > 0 && <span className="fd-pill-badge tone-accent tnum">{workingCount}</span>}
          </button>
        </nav>

        {view === 'chat' && (
          <div className="fd-thread-bar">
            <Popover.Root open={threadMenuOpen} onOpenChange={setThreadMenuOpen}>
              <Popover.Trigger asChild>
                <button type="button" className="fd-thread-trigger" title="切换或管理协作工单">
                  <span className="fd-thread-title">{activeThread?.title || '新协作对话'}</span>
                  {activeThread?.worktreeName && (
                    <span className="fd-repo-tag">
                      <FolderGit2 size={11} />
                      <span>{activeThread.worktreeName}</span>
                    </span>
                  )}
                  <ChevronDown size={12} className="fd-muted-icon" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content className="fd-popover fd-thread-popover" align="start" sideOffset={6}>
                  <div className="fd-popover-head">
                    <span>工单列表 ({threads.length})</span>
                    <button
                      type="button"
                      className="fd-btn-ghost fd-btn-xs"
                      onClick={() => {
                        setThreadMenuOpen(false)
                        onNewThread()
                      }}
                    >
                      <Plus size={12} />
                      <span>新建</span>
                    </button>
                  </div>
                  <div className="fd-thread-menu-list">
                    {threads.map((t) => {
                      const isCur = t.id === (activeThreadId || activeThread?.id)
                      const isAtt = t.stage?.group === 'person'
                      const isWork = t.running || t.stage?.group === 'working'
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className={`fd-thread-menu-item${isCur ? ' is-active' : ''}`}
                          onClick={() => {
                            setThreadMenuOpen(false)
                            onSelectThread(t.id)
                          }}
                        >
                          <span
                            className={`fd-live-dot ${isAtt ? 'tone-danger' : isWork ? 'tone-accent is-pulse' : 'tone-ok'}`}
                          />
                          <div className="fd-thread-menu-body">
                            <div className="fd-thread-menu-title">{t.title || '新协作对话'}</div>
                            <div className="fd-thread-menu-sub">
                              <span>{t.worktreeName || '活跃工作区'}</span>
                              <span className="tnum">{Math.ceil((t.messageCount || 0) / 2)} 轮</span>
                            </div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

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
        <button
          type="button"
          className="fd-btn-ghost fd-btn-sm"
          onClick={() => onOpenMemory('thread')}
          title="查看与编辑工作记忆、事件库、memfw 长期记忆"
        >
          <BookOpen size={13} />
          <span>记忆</span>
          {memLabel && <span className="fd-subtle-meta tnum">{memLabel}</span>}
        </button>

        <button
          type="button"
          className={`fd-btn-ghost fd-btn-sm${showRail ? ' is-active' : ''}`}
          onClick={onToggleRail}
          title="展开 / 收起右侧任务与额度侧栏 (⌘.) · 搜日志 (⌘K)"
        >
          {activeJobsCount > 0 ? (
            <span className="fd-live-dot tone-warn is-pulse" />
          ) : (
            <PanelRight size={13} />
          )}
          <span>{activeJobsCount > 0 ? `任务 ${activeJobsCount}` : `池 ${readyCount}/${roster.length}`}</span>
        </button>

        <button
          type="button"
          className="fd-icon-btn"
          onClick={onRefresh}
          disabled={refreshing}
          title="刷新状态与额度"
        >
          <RefreshCw size={13} className={refreshing ? 'fd-spin' : ''} />
        </button>
      </div>
    </header>
  )
}
