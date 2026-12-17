import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DropdownMenu, Popover, Switch, Tabs, Tooltip } from 'radix-ui'
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Crosshair,
  Eye,
  EyeOff,
  FolderPlus,
  GitBranch,
  History,
  Kanban,
  Layers,
  ListTodo,
  MoreHorizontal,
  Palette,
  PanelLeftClose,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import {
  AddRepoDialog,
  CreateWorkspaceDialog,
  GroupEditorDialog,
  ProjectMetaDialog,
  RemoveWorktreeDialog
} from './Dialogs'
import {
  formatFutureTime,
  formatRelTime,
  formatTokens,
  rpc,
  type AutomationRow,
  type GroupDef,
  type ProjectRow,
  type SessionRow,
  type TerminalRow,
  type ViewSnapshot,
  type WorkspaceRow
} from './types'

type FilterId = 'all' | 'running' | 'dirty' | 'remote' | 'hidden' | 'archived'
type TabId = 'projects' | 'automations' | 'sessions'

function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="rx-tooltip" sideOffset={5}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

function TerminalPopover({
  ws,
  onToast,
  onOpenSuperAgent
}: {
  ws: WorkspaceRow
  onToast: (msg: string, isErr?: boolean) => void
  onOpenSuperAgent: (wsId: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [items, setItems] = useState<TerminalRow[]>([])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await rpc('views.listTerminals', { workspaceId: ws.id })
      setItems(res?.terminals || [])
    } catch {
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [ws.id])

  useEffect(() => {
    if (open) load()
  }, [open, load])

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          className="ibtn sm"
          title={`终端 (${ws.status?.terminalCount || 0})`}
          onClick={(e) => e.stopPropagation()}
        >
          <Terminal size={12} strokeWidth={1.7} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="rx-popover sm" align="end" sideOffset={4} onClick={(e) => e.stopPropagation()}>
          <div className="pop-head">
            <span className="pop-title">终端 · {ws.name}</span>
            <button
              className="btn-link"
              onClick={async () => {
                setOpen(false)
                await onOpenSuperAgent(ws.id)
              }}
            >
              <Layers size={11} /> Super-Agent
            </button>
            <button
              className="btn-link"
              onClick={async () => {
                const res = await rpc('views.createTerminal', { workspaceId: ws.id })
                if (!res?.ok) onToast(res?.error || '新建终端失败', true)
                else {
                  onToast('已新建并聚焦终端')
                  setOpen(false)
                }
              }}
            >
              <Plus size={11} /> 新建
            </button>
          </div>
          {loading ? (
            <div className="pop-empty">读取中…</div>
          ) : items.length === 0 ? (
            <div className="pop-empty">暂无打开的终端</div>
          ) : (
            <div className="pop-list">
              {items.map((t) => (
                <button
                  key={t.id}
                  className="pop-item"
                  onClick={async () => {
                    const res = await rpc('views.focusTerminal', { terminalId: t.id })
                    if (!res?.ok) onToast(res?.error || '聚焦失败', true)
                    else setOpen(false)
                  }}
                >
                  <Terminal size={12} className="muted-ic" />
                  <span className="truncate">{t.title || t.id}</span>
                </button>
              ))}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export default function App() {
  const [tab, setTab] = useState<TabId>('projects')
  const [snap, setSnap] = useState<ViewSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyViewId, setBusyViewId] = useState<string | null>(null)
  const [resumingId, setResumingId] = useState<string | null>(null)
  const renameSettledRef = useRef(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterId>('all')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null)
  const [renamingDraft, setRenamingDraft] = useState('')
  const [sceneOpen, setSceneOpen] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)

  // Dialog states
  const [addRepoOpen, setAddRepoOpen] = useState(false)
  const [createWsProj, setCreateWsProj] = useState<ProjectRow | null>(null)
  const [groupDialog, setGroupDialog] = useState<{ open: boolean; group: GroupDef | null }>({ open: false, group: null })
  const [metaProj, setMetaProj] = useState<ProjectRow | null>(null)
  const [removeWs, setRemoveWs] = useState<WorkspaceRow | null>(null)

  // Secondary tabs
  const [automations, setAutomations] = useState<AutomationRow[] | null>(null)
  const [loadingAutos, setLoadingAutos] = useState(false)
  const [sessions, setSessions] = useState<SessionRow[] | null>(null)
  const [loadingSessions, setLoadingSessions] = useState(false)
  const [sessionQuery, setSessionQuery] = useState('')

  // Toast
  const [toasts, setToasts] = useState<{ id: number; text: string; err: boolean }[]>([])

  const toast = useCallback((text: string, err = false) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-2), { id, text, err }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 2600)
  }, [])

  const loadSnapshot = useCallback(async (forceGit = false) => {
    setLoading(true)
    try {
      const res = await rpc('views.getSnapshot', { forceGit })
      if (res?.snapshot) setSnap(res.snapshot)
    } catch (err: any) {
      toast(`刷新失败：${err?.message || err}`, true)
    } finally {
      setLoading(false)
    }
  }, [toast])

  const loadAutomations = useCallback(async () => {
    setLoadingAutos(true)
    try {
      const res = await rpc('views.listAutomations', {})
      if (!res?.ok) throw new Error(res?.error || '读取自动化失败')
      setAutomations(res.automations || [])
    } catch (err: any) {
      toast(String(err?.message || err), true)
      setAutomations([])
    } finally {
      setLoadingAutos(false)
    }
  }, [toast])

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true)
    try {
      const res = await rpc('views.listSessions', { limit: 40 })
      if (!res?.ok) throw new Error(res?.error || '读取会话失败')
      setSessions(res.sessions || [])
    } catch (err: any) {
      toast(String(err?.message || err), true)
      setSessions([])
    } finally {
      setLoadingSessions(false)
    }
  }, [toast])

  useEffect(() => {
    loadSnapshot(false)
    const off = window.orca?.plugin?.on?.('views:snapshot', (nextSnap: ViewSnapshot) => {
      if (nextSnap && Array.isArray(nextSnap.projects)) {
        setSnap(nextSnap)
        setLoading(false)
      }
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [loadSnapshot])

  const handleTabChange = (next: string) => {
    const t = next as TabId
    setTab(t)
    if (t === 'automations' && automations === null) loadAutomations()
    if (t === 'sessions' && sessions === null) loadSessions()
  }

  const runAction = async (action: string, okMsg?: string) => {
    try {
      const res = await rpc('views.runCommand', { action })
      if (!res?.ok) throw new Error(res?.error || '执行失败')
      if (okMsg) toast(okMsg)
    } catch (err: any) {
      toast(String(err?.message || err), true)
    }
  }

  const applyView = async (viewId: string) => {
    setBusyViewId(viewId)
    setSceneOpen(false)
    try {
      const res = await rpc('views.applyView', { viewId })
      if (res?.snapshot) setSnap(res.snapshot)
      const label = (res?.snapshot || snap)?.views?.find((v: any) => v.id === viewId)?.name || viewId
      const prot = res?.protectedCount > 0 ? `（保留 ${res.protectedCount} 运行中）` : ''
      toast(`已切至「${label}」· 调整 ${res?.applied ?? 0} 项${prot}`)
    } catch (err: any) {
      toast(`切换失败：${err?.message || err}`, true)
    } finally {
      setBusyViewId(null)
    }
  }

  const runAutoTidy = async () => {
    setSceneOpen(false)
    try {
      const res = await rpc('views.autoTidy', {})
      if (res?.snapshot) setSnap(res.snapshot)
      toast(res?.applied > 0 ? `已收起 ${res.applied} 个闲置项目` : '没有需要收起的闲置项目')
    } catch (err: any) {
      toast(String(err?.message || err), true)
    }
  }

  const toggleProjectHidden = async (p: ProjectRow) => {
    const nextHidden = !p.hidden
    try {
      const res = await rpc('views.toggleProjectHidden', {
        projectId: p.id,
        hostId: p.hostId,
        hidden: nextHidden
      })
      if (!res?.ok) throw new Error(res?.error || '切换失败')
      if (res.snapshot) setSnap(res.snapshot)
      toast(nextHidden ? `已隐藏 ${p.name}` : `已显示 ${p.name}`)
    } catch (err: any) {
      toast(String(err?.message || err), true)
    }
  }

  const openWorkspace = async (wsId: string) => {
    try {
      const res = await rpc('views.openWorkspace', { workspaceId: wsId })
      if (!res?.ok) throw new Error(res?.error || '打开失败')
    } catch (err: any) {
      toast(`打开工作区失败：${err?.message || err}`, true)
    }
  }

  const openSuperAgent = async (wsId: string) => {
    try {
      const res = await rpc('views.openSuperAgent', { workspaceId: wsId }, 12_000)
      if (!res?.opened) throw new Error(res?.error || '打开 Super-Agent 工作台失败')
      if (res.fallbackToHome) {
        toast('远端项目已在本机 ~ 工作区打开 Super-Agent 工作台')
      }
    } catch (err: any) {
      toast(`打开工作台失败：${err?.message || err}`, true)
    }
  }

  const commitRename = async (ws: WorkspaceRow) => {
    if (renameSettledRef.current) return
    renameSettledRef.current = true
    const next = renamingDraft.trim()
    setRenamingWsId(null)
    if (!next || next === ws.name) return
    try {
      const res = await rpc('views.renameWorkspace', { workspaceId: ws.id, name: next })
      if (!res?.ok) throw new Error(res?.error || '重命名失败')
      if (res.snapshot) setSnap(res.snapshot)
      toast(`已重命名为 ${next}`)
    } catch (err: any) {
      toast(String(err?.message || err), true)
    }
  }

  const toggleExpand = (p: ProjectRow, currentlyExpanded: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (currentlyExpanded) {
        next.delete(p.key)
        next.add(`closed:${p.key}`)
      } else {
        next.delete(`closed:${p.key}`)
        next.add(p.key)
      }
      return next
    })
  }

  const filteredProjects = useMemo(() => {
    if (!snap) return []
    const q = query.trim().toLowerCase()
    return snap.projects.filter((p) => {
      if (filter === 'archived') {
        if (!p.archived) return false
      } else if (p.archived) {
        return false
      }
      if (filter === 'running' && !p.activity.hasRunningAgent) return false
      if (filter === 'dirty' && !p.activity.hasDirtyChanges) return false
      if (filter === 'remote' && !p.isRemote) return false
      if (filter === 'hidden' && !p.hidden) return false
      if (!q) return true
      return (
        p.name.toLowerCase().includes(q)
        || p.hostLabel.toLowerCase().includes(q)
        || (p.git?.branch || '').toLowerCase().includes(q)
        || p.workspaces.some((w) => w.name.toLowerCase().includes(q) || (w.branch || '').toLowerCase().includes(q))
      )
    })
  }, [snap, filter, query])

  const activeView = snap?.views.find((v) => v.id === snap.activeViewId) || snap?.views[0]
  const archivedCount = snap ? snap.projects.filter((p) => p.archived).length : 0

  const filterLabels: Record<FilterId, string> = {
    all: '全部',
    running: '仅运行中',
    dirty: '有改动',
    remote: '远端主机',
    hidden: '左侧已隐藏',
    archived: '已归档'
  }

  if (!snap) {
    return (
      <div className="shell">
        <div className="empty-page">{loading ? '正在同步 Orca 项目与工作树…' : '暂无项目数据'}</div>
      </div>
    )
  }

  const builtinViews = snap.views.filter((v) => v.kind === 'builtin')
  const groupViews = snap.views.filter((v) => v.kind === 'group')

  const renderProjectRow = (p: ProjectRow) => {
    const hasWs = p.workspaces.length > 0
    const autoOpen = p.activity.hasRunningAgent || p.workspaces.some((w) => w.isActive)
    const isExp = expanded.has(p.key) || (autoOpen && !expanded.has(`closed:${p.key}`))
    const isRunning = p.activity.workingCount > 0 || p.activity.permissionCount > 0

    return (
      <div key={p.key} className={`proj-wrap${p.hidden ? ' is-hidden' : ''}`}>
        <div
          className="proj-row"
          onClick={() => {
            if (hasWs) openWorkspace(p.workspaces[0].id)
            else toggleExpand(p, isExp)
          }}
        >
          <button
            type="button"
            className={`tree-chev${hasWs ? '' : ' is-empty'}`}
            onClick={(e) => {
              e.stopPropagation()
              if (hasWs) toggleExpand(p, isExp)
            }}
            aria-label={isExp ? '收起' : '展开'}
          >
            {hasWs && (isExp ? <ChevronDown size={12} strokeWidth={1.8} /> : <ChevronRight size={12} strokeWidth={1.8} />)}
          </button>

          <span className="mono-badge" style={{ '--badge-c': p.badge.color } as React.CSSProperties}>
            {p.badge.label}
          </span>

          <div className="proj-body">
            <div className="proj-line1">
              <span className="proj-name" title={p.path}>{p.name}</span>
              {p.isRemote && (
                <span className="inline-meta remote">
                  <Server size={10} /> {p.hostLabel}
                </span>
              )}
              {isRunning && (
                <span className="run-dot-pill" title={`${p.activity.workingCount} 运行中`}>
                  <span className="pulse-dot" />
                  {p.activity.workingCount + p.activity.permissionCount}
                </span>
              )}
            </div>
            {(p.git?.branch || (p.git?.dirtyCount ?? 0) > 0) && (
              <div className="proj-line2">
                {p.git?.branch && (
                  <span className="branch-txt" title={p.git.branch}>
                    <GitBranch size={10} strokeWidth={1.7} />
                    <span className="truncate">{p.git.branch}</span>
                  </span>
                )}
                {(p.git?.dirtyCount ?? 0) > 0 && (
                  <span className="dirty-txt">+{p.git!.dirtyCount}</span>
                )}
              </div>
            )}
          </div>

          {/* Static subtle indicators at rest */}
          <div className="row-indicators">
            {p.pinned && <Pin size={11} className="ic-pin" />}
            {p.hidden && <EyeOff size={11} className="ic-muted" />}
          </div>

          {/* Hover-revealed clean Lucide actions */}
          <div className="row-actions" onClick={(e) => e.stopPropagation()}>
            {hasWs && (
              <Tip label="直接打开 Super-Agent 工作台">
                <button className="ibtn sm" onClick={() => openSuperAgent(p.workspaces[0].id)}>
                  <Layers size={12.5} strokeWidth={1.8} />
                </button>
              </Tip>
            )}
            {p.kind === 'git' && (
              <Tip label="新建工作树">
                <button className="ibtn sm" onClick={() => setCreateWsProj(p)}>
                  <Plus size={13} strokeWidth={1.8} />
                </button>
              </Tip>
            )}
            <Tip label={p.hidden ? '在左侧栏显示' : '在左侧栏隐藏（不中断 Agent）'}>
              <button className="ibtn sm" onClick={() => toggleProjectHidden(p)}>
                {p.hidden ? <EyeOff size={13} strokeWidth={1.7} /> : <Eye size={13} strokeWidth={1.7} />}
              </button>
            </Tip>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button className="ibtn sm" aria-label="更多操作">
                  <MoreHorizontal size={13} strokeWidth={1.8} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="rx-menu" align="end" sideOffset={4}>
                  {hasWs && (
                    <DropdownMenu.Item className="rx-menu-item" onSelect={() => openSuperAgent(p.workspaces[0].id)}>
                      <Layers size={13} /> 打开 Super-Agent 工作台
                    </DropdownMenu.Item>
                  )}
                  {p.kind === 'git' && (
                    <DropdownMenu.Item className="rx-menu-item" onSelect={() => setCreateWsProj(p)}>
                      <Plus size={13} /> 新建工作树…
                    </DropdownMenu.Item>
                  )}
                  <DropdownMenu.Item
                    className="rx-menu-item"
                    onSelect={async () => {
                      try {
                        const res = await rpc('views.updateProjectMeta', {
                          projectKey: p.key,
                          patch: { pinned: !p.pinned }
                        })
                        if (res?.snapshot) setSnap(res.snapshot)
                      } catch (err: any) {
                        toast(`更新置顶状态失败：${err?.message || err}`, true)
                      }
                    }}
                  >
                    {p.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                    {p.pinned ? '取消置顶' : '置顶（切换场景不隐藏）'}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className="rx-menu-item" onSelect={() => toggleProjectHidden(p)}>
                    {p.hidden ? <Eye size={13} /> : <EyeOff size={13} />}
                    {p.hidden ? '在左侧栏显示' : '在左侧栏隐藏'}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className="rx-menu-item" onSelect={() => setMetaProj(p)}>
                    <Palette size={13} /> 分组与徽章设置…
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="rx-sep" />
                  <DropdownMenu.Item
                    className="rx-menu-item"
                    onSelect={async () => {
                      const nextArch = !p.archived
                      try {
                        const res = await rpc('views.updateProjectMeta', {
                          projectKey: p.key,
                          projectId: p.id,
                          hostId: p.hostId,
                          patch: { archived: nextArch }
                        })
                        if (res?.snapshot) setSnap(res.snapshot)
                        toast(nextArch ? `已归档 ${p.name}` : `已取消归档 ${p.name}`)
                      } catch (err: any) {
                        toast(`归档操作失败：${err?.message || err}`, true)
                      }
                    }}
                  >
                    <Archive size={13} />
                    {p.archived ? '取消归档' : '归档（永久排除）'}
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </div>

        {isExp && hasWs && (
          <div className="ws-tree">
            {p.workspaces.map((ws) => {
              const st = ws.status?.state || 'inactive'
              const dotMod =
                st === 'working'
                  ? 'working'
                  : st === 'permission'
                    ? 'permission'
                    : ws.status?.unread
                      ? 'unread'
                      : st === 'active'
                        ? 'active'
                        : 'idle'
              const isRenaming = renamingWsId === ws.id
              const canRemove = ws.kind === 'worktree' && ws.name !== 'main' && ws.name !== 'master'

              return (
                <div
                  key={ws.id}
                  className={`ws-item${ws.isActive ? ' is-active' : ''}`}
                  onClick={() => { if (!isRenaming) openWorkspace(ws.id) }}
                >
                  <span className={`ws-dot ${dotMod}`} />
                  {isRenaming ? (
                    <input
                      className="ws-rename-input"
                      autoFocus
                      value={renamingDraft}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenamingDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitRename(ws)
                        }
                        if (e.key === 'Escape') {
                          renameSettledRef.current = true
                          setRenamingWsId(null)
                        }
                      }}
                      onBlur={() => commitRename(ws)}
                    />
                  ) : (
                    <span className="ws-title" title={ws.path}>{ws.name}</span>
                  )}

                  {!isRenaming && ws.status?.lastActivityAt && (
                    <span className="ws-time">{formatRelTime(ws.status.lastActivityAt)}</span>
                  )}

                  {!isRenaming && (
                    <div className="ws-actions" onClick={(e) => e.stopPropagation()}>
                      <Tip label="直接打开 Super-Agent 工作台">
                        <button className="ibtn sm" onClick={() => openSuperAgent(ws.id)}>
                          <Layers size={11.5} strokeWidth={1.8} />
                        </button>
                      </Tip>
                      <TerminalPopover ws={ws} onToast={toast} onOpenSuperAgent={openSuperAgent} />
                      <button
                        className="ibtn sm"
                        title="重命名"
                        onClick={() => {
                          renameSettledRef.current = false
                          setRenamingWsId(ws.id)
                          setRenamingDraft(ws.name)
                        }}
                      >
                        <Pencil size={11.5} strokeWidth={1.7} />
                      </button>
                      {canRemove && (
                        <button
                          className="ibtn sm danger"
                          title="移除工作树"
                          onClick={() => setRemoveWs(ws)}
                        >
                          <Trash2 size={11.5} strokeWidth={1.7} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  const renderGroup = (
    group: { id: string; name: string; color: string; collapsed: boolean },
    members: ProjectRow[],
    opts: { editable: boolean; focusable: boolean }
  ) => {
    if (members.length === 0 && !opts.editable) return null
    const isCollapsed = group.collapsed && !query.trim()
    const runningInGroup = members.reduce((s, p) => s + p.activity.workingCount + p.activity.permissionCount, 0)
    const isFocused = snap.activeViewId === group.id

    return (
      <section key={group.id} className="tree-group">
        <div
          className="group-row"
          onClick={async () => {
            if (!opts.editable) return
            try {
              const res = await rpc('views.toggleGroupCollapse', {
                groupId: group.id,
                collapsed: !isCollapsed
              })
              if (res?.snapshot) setSnap(res.snapshot)
            } catch (err: any) {
              toast(`切换分组折叠失败：${err?.message || err}`, true)
            }
          }}
        >
          <span className="group-chev">
            {isCollapsed ? <ChevronRight size={12} strokeWidth={1.8} /> : <ChevronDown size={12} strokeWidth={1.8} />}
          </span>
          <span className="group-dot" style={{ backgroundColor: group.color }} />
          <span className="group-title">{group.name}</span>
          <span className="group-num">{members.length}</span>
          {runningInGroup > 0 && (
            <span className="run-dot-pill">
              <Zap size={9} strokeWidth={2.2} /> {runningInGroup}
            </span>
          )}
          <div className="group-actions" onClick={(e) => e.stopPropagation()}>
            {opts.focusable && (
              <Tip label={isFocused ? '当前已聚焦此组' : '仅在左侧栏聚焦此组'}>
                <button
                  className={`ibtn sm${isFocused ? ' is-accent' : ''}`}
                  onClick={() => applyView(group.id)}
                >
                  <Crosshair size={12} strokeWidth={1.75} />
                </button>
              </Tip>
            )}
            {opts.editable && (
              <Tip label="编辑分组">
                <button
                  className="ibtn sm"
                  onClick={() => {
                    const def = snap.groups.find((g) => g.id === group.id) || null
                    setGroupDialog({ open: true, group: def })
                  }}
                >
                  <Pencil size={11.5} strokeWidth={1.7} />
                </button>
              </Tip>
            )}
          </div>
        </div>
        {!isCollapsed && (
          <div className="group-items">
            {members.length > 0 ? (
              members.map(renderProjectRow)
            ) : (
              <div className="group-empty">暂无项目</div>
            )}
          </div>
        )}
      </section>
    )
  }

  const filteredSessions = (sessions || []).filter((s) => {
    const q = sessionQuery.trim().toLowerCase()
    if (!q) return true
    return (
      (s.title || '').toLowerCase().includes(q)
      || (s.agent || '').toLowerCase().includes(q)
      || (s.branch || '').toLowerCase().includes(q)
    )
  })

  return (
    <Tooltip.Provider delayDuration={380}>
      <div className="shell">
        {/* 1. Compact Native Top Command Bar (36px) */}
        <header className="topbar">
          <div className="topbar-left">
            <Tip label="上一工作区">
              <button className="ibtn" onClick={() => runAction('worktree.history.back')}>
                <ArrowLeft size={14} strokeWidth={1.7} />
              </button>
            </Tip>
            <Tip label="下一工作区">
              <button className="ibtn" onClick={() => runAction('worktree.history.forward')}>
                <ArrowRight size={14} strokeWidth={1.7} />
              </button>
            </Tip>

            {/* Scene Focus Switcher Popover */}
            <Popover.Root open={sceneOpen} onOpenChange={setSceneOpen}>
              <Popover.Trigger asChild>
                <button className="scene-trigger" disabled={Boolean(busyViewId)}>
                  <span
                    className="scene-dot"
                    style={{ backgroundColor: activeView?.color || 'var(--primary)' }}
                  />
                  <span className="truncate">{busyViewId ? '切换中…' : (activeView?.name || '全部')}</span>
                  <span className="scene-ratio">{snap.stats.visible}/{snap.stats.nonArchived}</span>
                  <ChevronDown size={12} strokeWidth={1.8} className="muted-ic" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content className="rx-popover" align="start" sideOffset={5}>
                  <div className="pop-section-label">动态场景</div>
                  <div className="pop-list">
                    {builtinViews.map((v) => (
                      <button
                        key={v.id}
                        className={`pop-item${snap.activeViewId === v.id ? ' is-selected' : ''}`}
                        onClick={() => applyView(v.id)}
                      >
                        <span className="scene-dot" style={{ backgroundColor: v.color }} />
                        <span className="truncate">{v.name}</span>
                        <span className="pop-count">{v.count}</span>
                        {snap.activeViewId === v.id && <Check size={12} strokeWidth={2.2} />}
                      </button>
                    ))}
                  </div>

                  {groupViews.length > 0 && (
                    <>
                      <div className="rx-sep" />
                      <div className="pop-section-label">自定义分组</div>
                      <div className="pop-list">
                        {groupViews.map((v) => (
                          <button
                            key={v.id}
                            className={`pop-item${snap.activeViewId === v.id ? ' is-selected' : ''}`}
                            onClick={() => applyView(v.id)}
                          >
                            <span className="scene-dot" style={{ backgroundColor: v.color }} />
                            <span className="truncate">{v.name}</span>
                            <span className="pop-count">{v.count}</span>
                            {snap.activeViewId === v.id && <Check size={12} strokeWidth={2.2} />}
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  <div className="rx-sep" />
                  <div className="pop-switch-row">
                    <span>保护运行中 Agent</span>
                    <Switch.Root
                      className="rx-switch"
                      checked={snap.protectActiveAgents}
                      onCheckedChange={async (checked) => {
                        try {
                          const res = await rpc('views.setProtectActive', { enabled: checked })
                          if (res?.snapshot) setSnap(res.snapshot)
                        } catch (err: any) {
                          toast(`切换保护开关失败：${err?.message || err}`, true)
                        }
                      }}
                    >
                      <Switch.Thumb className="rx-switch-thumb" />
                    </Switch.Root>
                  </div>
                  <div className="rx-sep" />
                  <div className="pop-list">
                    <button className="pop-item" onClick={runAutoTidy}>
                      <Sparkles size={13} className="muted-ic" />
                      <span>收起闲置项目</span>
                    </button>
                    <button
                      className="pop-item"
                      onClick={() => {
                        setSceneOpen(false)
                        setGroupDialog({ open: true, group: null })
                      }}
                    >
                      <FolderPlus size={13} className="muted-ic" />
                      <span>新建项目分组…</span>
                    </button>
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>

          <div className="topbar-right">
            <Tip label="折叠 / 展开原生左侧栏">
              <button className="ibtn" onClick={() => runAction('sidebar.left.toggle', '已切换原生左侧栏')}>
                <PanelLeftClose size={14} strokeWidth={1.7} />
              </button>
            </Tip>

            <DropdownMenu.Root>
              <Tip label="新建项目或分组">
                <DropdownMenu.Trigger asChild>
                  <button className="ibtn">
                    <Plus size={14} strokeWidth={1.8} />
                  </button>
                </DropdownMenu.Trigger>
              </Tip>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="rx-menu" align="end" sideOffset={5}>
                  <DropdownMenu.Item className="rx-menu-item" onSelect={() => setAddRepoOpen(true)}>
                    <Plus size={13} /> 添加本地项目…
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className="rx-menu-item" onSelect={() => setGroupDialog({ open: true, group: null })}>
                    <FolderPlus size={13} /> 新建项目分组…
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>

            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button className="ibtn" aria-label="导航菜单">
                  <MoreHorizontal size={14} strokeWidth={1.8} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="rx-menu" align="end" sideOffset={5}>
                  <DropdownMenu.Item className="rx-menu-item" onSelect={() => runAction('view.tasks')}>
                    <ListTodo size={13} /> 打开任务视图
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className="rx-menu-item" onSelect={() => runAction('workspace.openBoard')}>
                    <Kanban size={13} /> 打开工作区看板
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="rx-sep" />
                  <DropdownMenu.Item className="rx-menu-item" onSelect={runAutoTidy}>
                    <Sparkles size={13} /> 自动收起闲置项目
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="rx-menu-item"
                    onSelect={() => {
                      loadSnapshot(true)
                      if (tab === 'automations') loadAutomations()
                      if (tab === 'sessions') loadSessions()
                    }}
                  >
                    <RefreshCw size={13} /> 刷新项目与 Git 状态
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </header>

        {/* 2. Minimal Radix Tabs (32px) */}
        <Tabs.Root className="tabs-root" value={tab} onValueChange={handleTabChange}>
          <Tabs.List className="tabs-list">
            <Tabs.Trigger className="tab-trigger" value="projects">
              <Layers size={12.5} strokeWidth={1.7} />
              <span>项目</span>
              <span className="tab-num">{snap.stats.nonArchived}</span>
              {snap.stats.runningAgents > 0 && <span className="pulse-dot sm" />}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="automations">
              <Clock size={12.5} strokeWidth={1.7} />
              <span>自动化</span>
              {automations && <span className="tab-num">{automations.length}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="sessions">
              <History size={12.5} strokeWidth={1.7} />
              <span>会话</span>
            </Tabs.Trigger>
          </Tabs.List>

          {/* Projects Tab */}
          <Tabs.Content className="tab-panel" value="projects">
            <div className="search-strip">
              <div className="search-box">
                <Search size={13} className="muted-ic" />
                <input
                  className="search-field"
                  placeholder="搜索项目、分支或主机…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button className="ibtn xs" onClick={() => setQuery('')} aria-label="清除搜索">
                    <X size={11} />
                  </button>
                )}
              </div>

              <Popover.Root open={filterOpen} onOpenChange={setFilterOpen}>
                <Tip label={`筛选：${filterLabels[filter]}`}>
                  <Popover.Trigger asChild>
                    <button className={`ibtn filter-btn${filter !== 'all' ? ' is-accent' : ''}`}>
                      <SlidersHorizontal size={13} strokeWidth={1.75} />
                      {filter !== 'all' && <span className="filter-dot" />}
                    </button>
                  </Popover.Trigger>
                </Tip>
                <Popover.Portal>
                  <Popover.Content className="rx-popover sm" align="end" sideOffset={5}>
                    <div className="pop-section-label">列表筛选</div>
                    <div className="pop-list">
                      {(
                        [
                          ['all', '全部项目', snap.stats.nonArchived],
                          ['running', '仅运行中', snap.stats.runningAgents],
                          ['dirty', '有未提交改动', snap.stats.dirtyProjects],
                          ['remote', '远端主机', snap.projects.filter((p) => p.isRemote && !p.archived).length],
                          ['hidden', '左侧已隐藏', snap.stats.hidden],
                          ...(archivedCount > 0 ? [['archived', '已归档', archivedCount] as const] : [])
                        ] as const
                      ).map(([id, label, cnt]) => (
                        <button
                          key={id}
                          className={`pop-item${filter === id ? ' is-selected' : ''}`}
                          onClick={() => {
                            setFilter(id as FilterId)
                            setFilterOpen(false)
                          }}
                        >
                          <span className="truncate">{label}</span>
                          <span className="pop-count">{cnt}</span>
                          {filter === id && <Check size={12} strokeWidth={2.2} />}
                        </button>
                      ))}
                    </div>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>

            {filter !== 'all' && (
              <div className="active-filter-bar">
                <span>筛选：{filterLabels[filter]} ({filteredProjects.length})</span>
                <button className="btn-link" onClick={() => setFilter('all')}>清除</button>
              </div>
            )}

            <div className="scroll-body">
              {filter === 'archived' ? (
                renderGroup(
                  { id: '__archived__', name: '已归档', color: '#71717a', collapsed: false },
                  filteredProjects,
                  { editable: false, focusable: false }
                )
              ) : (
                <>
                  {snap.groups.map((g) => {
                    const members = filteredProjects.filter((p) => p.groupId === g.id)
                    if (members.length === 0 && (query.trim() || filter !== 'all')) return null
                    return renderGroup(g, members, { editable: true, focusable: true })
                  })}
                  {(() => {
                    const ungrouped = filteredProjects.filter((p) => !p.groupId)
                    return ungrouped.length > 0
                      ? renderGroup(
                          { id: '__ungrouped__', name: '未分组', color: '#94a3b8', collapsed: false },
                          ungrouped,
                          { editable: false, focusable: false }
                        )
                      : null
                  })()}
                  {filteredProjects.length === 0 && (
                    <div className="empty-page">没有匹配的项目</div>
                  )}
                </>
              )}
            </div>
          </Tabs.Content>

          {/* Automations Tab */}
          <Tabs.Content className="tab-panel" value="automations">
            <div className="scroll-body padded">
              {loadingAutos ? (
                <div className="empty-page">读取定时自动化任务…</div>
              ) : !automations || automations.length === 0 ? (
                <div className="empty-page">当前暂无 Orca 定时自动化任务</div>
              ) : (
                automations.map((a) => (
                  <div key={a.id} className="flat-item">
                    <div className="flat-item-top">
                      <span className="flat-item-title" title={a.name}>{a.name || a.id}</span>
                      <button
                        className={`ibtn sm${a.enabled ? ' is-ok' : ''}`}
                        title={a.enabled ? '暂停自动化' : '启用自动化'}
                        onClick={async () => {
                          try {
                            const res = await rpc('views.toggleAutomation', {
                              automationId: a.id,
                              enabled: !a.enabled
                            })
                            if (!res?.ok) toast(res?.error || '切换失败', true)
                            else {
                              toast(a.enabled ? `已暂停「${a.name}」` : `已启用「${a.name}」`)
                              loadAutomations()
                            }
                          } catch (err: any) {
                            toast(`切换自动化失败：${err?.message || err}`, true)
                          }
                        }}
                      >
                        {a.enabled ? <Pause size={12} /> : <Play size={12} />}
                      </button>
                    </div>
                    <div className="flat-item-meta">
                      <span className={a.enabled ? 'ok-txt' : 'meta-muted'}>{a.enabled ? '已启用' : '已暂停'}</span>
                      {a.projectName && <span>· {a.projectName}</span>}
                      {a.schedule && <span className="mono">· {a.schedule}</span>}
                      {a.nextRunAt && <span>· {formatFutureTime(a.nextRunAt)}</span>}
                    </div>
                    {a.prompt && <div className="flat-item-sub">{a.prompt}</div>}
                  </div>
                ))
              )}
            </div>
          </Tabs.Content>

          {/* Sessions Tab */}
          <Tabs.Content className="tab-panel" value="sessions">
            <div className="search-strip">
              <div className="search-box">
                <Search size={13} className="muted-ic" />
                <input
                  className="search-field"
                  placeholder="搜索历史会话标题、Agent 或分支…"
                  value={sessionQuery}
                  onChange={(e) => setSessionQuery(e.target.value)}
                />
              </div>
              <Tip label="刷新会话列表">
                <button className="ibtn" onClick={loadSessions}>
                  <RefreshCw size={13} strokeWidth={1.7} />
                </button>
              </Tip>
            </div>
            <div className="scroll-body padded">
              {loadingSessions ? (
                <div className="empty-page">读取 Agent 历史会话…</div>
              ) : filteredSessions.length === 0 ? (
                <div className="empty-page">暂无匹配的历史会话</div>
              ) : (
                filteredSessions.map((s) => (
                  <div
                    key={s.sessionId}
                    className="flat-item clickable"
                    onClick={async () => {
                      if (!s.workspaceId || resumingId) return
                      if (s.running) {
                        await openWorkspace(s.workspaceId)
                        return
                      }
                      setResumingId(s.sessionId)
                      try {
                        const res = await rpc('views.resumeSession', {
                          workspaceId: s.workspaceId,
                          agent: s.agent,
                          sessionId: s.sessionId
                        })
                        if (!res?.ok) toast(res?.error || '续跑失败', true)
                        else toast(`已续跑 ${s.agent} 会话`)
                      } catch (err: any) {
                        toast(`续跑会话失败：${err?.message || err}`, true)
                      } finally {
                        setResumingId(null)
                      }
                    }}
                  >
                    <div className="flat-item-top">
                      <span className="flat-item-title" title={s.title || s.sessionId}>
                        {s.title || s.sessionId}
                      </span>
                      <span className={s.running ? 'ok-txt' : 'btn-link'}>
                        {s.running ? '运行中' : resumingId === s.sessionId ? '续跑中…' : '续跑'}
                      </span>
                    </div>
                    <div className="flat-item-meta">
                      <span>{s.agent}</span>
                      {s.branch && <span className="mono">· {s.branch.replace(/^[^/]+\//, '')}</span>}
                      {s.messageCount > 0 && <span>· {s.messageCount} 轮</span>}
                      {s.totalTokens > 0 && <span>· {formatTokens(s.totalTokens)}</span>}
                      {s.updatedAt && <span>· {formatRelTime(s.updatedAt)}</span>}
                    </div>
                  </div>
                ))
              )}
            </div>
          </Tabs.Content>
        </Tabs.Root>

        {/* Radix Dialogs */}
        <AddRepoDialog
          open={addRepoOpen}
          onClose={() => setAddRepoOpen(false)}
          groups={snap.groups}
          onSubmit={async (repoPath, groupId) => {
            const res = await rpc('views.addRepo', { repoPath, groupId })
            if (!res?.ok) {
              toast(res?.error || '添加失败', true)
              throw new Error(res?.error || 'failed')
            }
            if (res.snapshot) setSnap(res.snapshot)
            toast(`已添加项目`)
          }}
        />

        <CreateWorkspaceDialog
          project={createWsProj}
          onClose={() => setCreateWsProj(null)}
          onSubmit={async (payload) => {
            const res = await rpc('views.createWorkspace', { ...payload, open: true })
            if (!res?.ok) {
              toast(res?.error || '创建失败', true)
              throw new Error(res?.error || 'failed')
            }
            if (res.snapshot) setSnap(res.snapshot)
            toast('已创建并打开工作树')
          }}
        />

        <GroupEditorDialog
          open={groupDialog.open}
          group={groupDialog.group}
          snap={snap}
          onClose={() => setGroupDialog({ open: false, group: null })}
          onSave={async (payload) => {
            const res = await rpc('views.saveGroup', payload)
            if (!res?.ok) {
              toast(res?.error || '保存失败', true)
              throw new Error(res?.error || 'failed')
            }
            if (res.snapshot) setSnap(res.snapshot)
            toast(`已保存分组「${payload.name}」`)
          }}
          onDelete={async (group) => {
            try {
              const res = await rpc('views.deleteGroup', { groupId: group.id })
              if (res?.ok === false) {
                toast(res?.error || '删除分组失败', true)
                throw new Error(res?.error || 'failed')
              }
              if (res?.snapshot) setSnap(res.snapshot)
              toast(`已删除分组「${group.name}」`)
            } catch (err: any) {
              toast(`删除分组失败：${err?.message || err}`, true)
              throw err
            }
          }}
        />

        <ProjectMetaDialog
          project={metaProj}
          snap={snap}
          onClose={() => setMetaProj(null)}
          onSave={async (project, patch) => {
            try {
              await rpc('views.assignProjectGroup', { projectKey: project.key, groupId: patch.groupId })
              const res = await rpc('views.updateProjectMeta', {
                projectKey: project.key,
                patch: { badge: patch.badge, color: patch.color }
              })
              if (res?.snapshot) setSnap(res.snapshot)
              toast(`已更新 ${project.name}`)
            } catch (err: any) {
              toast(`更新项目设置失败：${err?.message || err}`, true)
              throw err
            }
          }}
        />

        <RemoveWorktreeDialog
          worktree={removeWs}
          onClose={() => setRemoveWs(null)}
          onConfirm={async (ws) => {
            const res = await rpc('views.removeWorkspace', { workspaceId: ws.id })
            if (!res?.ok) {
              toast(res?.error || '移除失败', true)
              throw new Error(res?.error || 'failed')
            }
            if (res.snapshot) setSnap(res.snapshot)
            toast(`已移除工作树 ${ws.name}`)
          }}
        />

        {/* Subtle bottom toast stack */}
        <div className="toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast-pill${t.err ? ' is-err' : ''}`}>
              {t.text}
            </div>
          ))}
        </div>
      </div>
    </Tooltip.Provider>
  )
}
