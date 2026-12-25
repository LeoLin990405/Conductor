import React, { useEffect, useRef, useState } from 'react'
import { Dialog, Tabs } from 'radix-ui'
import { BookOpen, RefreshCw, Save, Trash2, X } from 'lucide-react'
import { formatRelativeTime } from '../../../ui-shared/ipc'
import { supervisorApi } from '../lib/supervisorApi'
import { SupervisorSnapshot } from '../lib/types'
import { MemoryArtifactsTab } from './memory/MemoryArtifactsTab'
import { MemoryMemfwTab } from './memory/MemoryMemfwTab'
import { formatEventDescription } from './memory/memorySheetHelpers'

interface MemorySheetProps {
  open: boolean
  onOpenChange: (v: boolean) => void
  initialTab: 'thread' | 'artifacts' | 'events' | 'memfw'
  snap: SupervisorSnapshot
  threadId: string | null
  onToast: (msg: string) => void
  onSnapshotUpdated: (snap: SupervisorSnapshot) => void
}

export function MemorySheet({
  open,
  onOpenChange,
  initialTab,
  snap,
  threadId,
  onToast,
  onSnapshotUpdated
}: MemorySheetProps) {
  const [tab, setTab] = useState<'thread' | 'artifacts' | 'events' | 'memfw'>(initialTab)
  const [memContent, setMemContent] = useState('')
  const [memPath, setMemPath] = useState('')
  const [memLoading, setMemLoading] = useState(false)
  const [memSaving, setMemSaving] = useState(false)
  const [memClearing, setMemClearing] = useState(false)
  const [confirmClearMem, setConfirmClearMem] = useState(false)
  const clearMemTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [scratchData, setScratchData] = useState<any>(null)
  const [scratchLoading, setScratchLoading] = useState(false)
  const [scratchFilter, setScratchFilter] = useState<'all' | 'doc' | 'dir' | 'log'>('all')
  const [selectedScratch, setSelectedScratch] = useState<any>(null)
  const [scratchReading, setScratchReading] = useState(false)
  const [confirmScratchDel, setConfirmScratchDel] = useState<string | null>(null)
  const [deletingScratch, setDeletingScratch] = useState<string | null>(null)
  const [eventsData, setEventsData] = useState<any>(null)
  const [eventsLoading, setEventsLoading] = useState(false)
  const [worktreeOnly, setWorktreeOnly] = useState(false)
  const [memfwHealth, setMemfwHealth] = useState<any>(null)
  const [memfwQuery, setMemfwQuery] = useState('')
  const [memfwSearchedQuery, setMemfwSearchedQuery] = useState('')
  const [memfwResults, setMemfwResults] = useState<any[]>([])
  const [memfwRetrievalHealth, setMemfwRetrievalHealth] = useState<any>(null)
  const [memfwLoading, setMemfwLoading] = useState(false)
  const [selectedMem, setSelectedMem] = useState<any>(null)
  const [selectedMemLoading, setSelectedMemLoading] = useState(false)
  const [handoffList, setHandoffList] = useState<any[]>([])
  const [pullingHandoffId, setPullingHandoffId] = useState<string | null>(null)

  useEffect(() => { setTab(initialTab) }, [initialTab])

  const loadMemory = async () => {
    setMemLoading(true)
    try {
      const res = await supervisorApi.readMemory(threadId)
      setMemContent(String(res?.content || ''))
      setMemPath(String(res?.path || ''))
    } catch (err: any) {
      onToast(`读取记忆失败：${err?.message || err}`)
    } finally {
      setMemLoading(false)
    }
  }

  const loadEvents = async (onlyWt = worktreeOnly) => {
    setEventsLoading(true)
    try {
      const res = await supervisorApi.getEvents({ threadId, limit: 150, worktreeOnly: onlyWt })
      setEventsData(res)
    } catch (err: any) {
      onToast(`读取事件库失败：${err?.message || err}`)
    } finally {
      setEventsLoading(false)
    }
  }

  const loadMemfwOverview = async (forceHealth = false) => {
    setMemfwLoading(true)
    try {
      const [hRes, cRes] = await Promise.all([
        supervisorApi.memfwHealth(forceHealth).catch(() => null),
        supervisorApi.memfwConversations({ projectHint: snap.activeThread?.worktreeName || '', limit: 6 }).catch(() => ({ sessions: [] }))
      ])
      if (hRes) setMemfwHealth(hRes)
      if (Array.isArray(cRes?.sessions)) setHandoffList(cRes.sessions)
    } catch (err: any) {
      onToast(`加载 memfw 状态失败：${err?.message || err}`)
    } finally {
      setMemfwLoading(false)
    }
  }

  const searchMemfw = async (q = memfwQuery) => {
    const clean = q.trim()
    if (!clean) {
      setMemfwSearchedQuery('')
      setMemfwResults([])
      setMemfwRetrievalHealth(null)
      return
    }
    setMemfwLoading(true)
    try {
      const sRes = await supervisorApi.memfwSearch({ query: clean, limit: 8 })
      setMemfwSearchedQuery(clean)
      setMemfwResults(sRes?.items || [])
      setMemfwRetrievalHealth(sRes?.retrievalHealth || null)
      if (sRes?.error) onToast(`检索告警：${sRes.error}`)
    } catch (err: any) {
      onToast(`检索 memfw 失败：${err?.message || err}`)
    } finally {
      setMemfwLoading(false)
    }
  }

  const openMemfwDetail = async (id: string) => {
    if (!id) return
    setSelectedMemLoading(true)
    try {
      const res = await supervisorApi.memfwShow({ id, includeRelated: true })
      if (res?.ok) setSelectedMem(res)
      else onToast(`读取记忆详情失败：${res?.error || '未知错误'}`)
    } catch (err: any) {
      onToast(`读取记忆详情失败：${err?.message || err}`)
    } finally {
      setSelectedMemLoading(false)
    }
  }

  const loadScratch = async () => {
    setScratchLoading(true)
    try {
      setScratchData(await supervisorApi.listScratch(threadId))
    } catch (err: any) {
      onToast(`读取产物目录失败：${err?.message || err}`)
    } finally {
      setScratchLoading(false)
    }
  }

  const openScratchDoc = async (name: string) => {
    setScratchReading(true)
    try {
      const res = await supervisorApi.readScratch(threadId, name)
      if (res?.ok) setSelectedScratch(res)
      else onToast(res?.error || '无法预览该产物')
    } catch (err: any) {
      onToast(`读取产物失败：${err?.message || err}`)
    } finally {
      setScratchReading(false)
    }
  }

  const handleDeleteScratch = async (name: string) => {
    if (confirmScratchDel !== name) {
      setConfirmScratchDel(name)
      setTimeout(() => setConfirmScratchDel((cur) => (cur === name ? null : cur)), 3200)
      return
    }
    setConfirmScratchDel(null)
    setDeletingScratch(name)
    try {
      const res = await supervisorApi.deleteScratch(threadId, name)
      if (res?.ok) {
        setScratchData(res)
        if (selectedScratch?.name === name) setSelectedScratch(null)
        onToast(`已清理 scratch 产物：${name}`)
      } else {
        onToast(`清理失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`清理失败：${err?.message || err}`)
    } finally {
      setDeletingScratch(null)
    }
  }

  useEffect(() => {
    setSelectedScratch(null)
    setSelectedMem(null)
    setConfirmScratchDel(null)
    setConfirmClearMem(false)
    if (clearMemTimerRef.current) {
      clearTimeout(clearMemTimerRef.current)
      clearMemTimerRef.current = null
    }
  }, [open, threadId])

  useEffect(() => () => { if (clearMemTimerRef.current) clearTimeout(clearMemTimerRef.current) }, [])

  useEffect(() => {
    if (!open) return
    if (tab === 'thread') loadMemory()
    else if (tab === 'artifacts') loadScratch()
    else if (tab === 'events') loadEvents(worktreeOnly)
    else if (tab === 'memfw') loadMemfwOverview(false)
  }, [open, tab, threadId])

  const saveMemory = async () => {
    setMemSaving(true)
    try {
      const res = await supervisorApi.writeMemory(threadId, memContent)
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已保存 memory.md')
    } catch (err: any) {
      onToast(`保存失败：${err?.message || err}`)
    } finally {
      setMemSaving(false)
    }
  }

  const clearMemory = async () => {
    if (memClearing) return
    if (!confirmClearMem) {
      setConfirmClearMem(true)
      if (clearMemTimerRef.current) clearTimeout(clearMemTimerRef.current)
      clearMemTimerRef.current = setTimeout(() => {
        setConfirmClearMem(false)
        clearMemTimerRef.current = null
      }, 3200)
      return
    }
    if (clearMemTimerRef.current) {
      clearTimeout(clearMemTimerRef.current)
      clearMemTimerRef.current = null
    }
    setConfirmClearMem(false)
    setMemClearing(true)
    try {
      const res = await supervisorApi.clearMemory(threadId)
      setMemContent('')
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已清空 memory.md')
    } catch (err: any) {
      onToast(`清空失败：${err?.message || err}`)
    } finally {
      setMemClearing(false)
    }
  }

  const pullHandoff = async (s: any) => {
    const sid = String(s.sessionId || s.id || '')
    if (!sid || pullingHandoffId) return
    setPullingHandoffId(sid)
    try {
      const res = await supervisorApi.memfwHandoff({
        sessionId: sid,
        app: s.app || '',
        project: s.project || '',
        title: s.title || ''
      })
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已导入跨 App 会话交接包')
      onOpenChange(false)
    } catch (err: any) {
      onToast(`导入交接包失败：${err?.message || err}`)
    } finally {
      setPullingHandoffId(null)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fd-sheet-overlay" />
        <Dialog.Content className="fd-sheet" aria-describedby={undefined}>
          <div className="fd-sheet-head">
            <div className="fd-row-gap">
              <BookOpen size={15} />
              <Dialog.Title className="fd-sheet-title">工单记忆 · 事件库 · memfw</Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="fd-icon-btn" title="关闭">
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>

          <Tabs.Root value={tab} onValueChange={(v) => setTab(v as any)} className="fd-sheet-tabs">
            <Tabs.List className="fd-rail-tablist fd-sheet-tablist-4">
              <Tabs.Trigger value="thread" className="fd-rail-tab">工作记忆</Tabs.Trigger>
              <Tabs.Trigger value="artifacts" className="fd-rail-tab">
                产物 ({scratchData?.items?.length ?? snap.activeEventStore?.artifactCount ?? 0})
              </Tabs.Trigger>
              <Tabs.Trigger value="events" className="fd-rail-tab">
                事件库 ({eventsData?.stats?.total ?? snap.activeEventStore?.stats?.total ?? 0})
              </Tabs.Trigger>
              <Tabs.Trigger value="memfw" className="fd-rail-tab">
                memfw {memfwHealth?.version ? `v${memfwHealth.version}` : ''}
              </Tabs.Trigger>
            </Tabs.List>

            <Tabs.Content value="thread" className="fd-sheet-body">
              {memPath && <div className="fd-log-meta mono">{memPath}</div>}
              {memLoading ? (
                <div className="fd-inspector-empty">正在读取 memory.md…</div>
              ) : (
                <>
                  <textarea
                    className="fd-mem-editor mono"
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder="此处记录当前工单的关键决策、约束与已完成里程碑…"
                  />
                  <div className="fd-sheet-foot">
                    <button
                      type="button"
                      className="fd-btn-ghost fd-btn-sm is-danger"
                      disabled={memSaving || memClearing || !memContent}
                      title={confirmClearMem ? '再点一次永久清空 memory.md' : '清空当前工单 memory.md'}
                      onClick={clearMemory}
                    >
                      <Trash2 size={12} />
                      <span>{memClearing ? '清空中…' : confirmClearMem ? '确认清空？' : '清空'}</span>
                    </button>
                    <button type="button" className="fd-btn-primary fd-btn-sm" disabled={memSaving || memClearing} onClick={saveMemory}>
                      <Save size={12} />
                      <span>{memSaving ? '保存中…' : '保存 memory.md'}</span>
                    </button>
                  </div>
                </>
              )}
            </Tabs.Content>

            <Tabs.Content value="artifacts" className="fd-sheet-body">
              <MemoryArtifactsTab
                scratchData={scratchData}
                scratchLoading={scratchLoading}
                scratchFilter={scratchFilter}
                onFilterChange={setScratchFilter}
                selectedScratch={selectedScratch}
                scratchReading={scratchReading}
                confirmScratchDel={confirmScratchDel}
                deletingScratch={deletingScratch}
                onRefresh={loadScratch}
                onSelectDoc={openScratchDoc}
                onClearSelected={() => setSelectedScratch(null)}
                onDelete={handleDeleteScratch}
                onToast={onToast}
              />
            </Tabs.Content>

            <Tabs.Content value="events" className="fd-sheet-body">
              <div className="fd-rail-section-head">
                <label className="fd-check-label">
                  <input
                    type="checkbox"
                    checked={worktreeOnly}
                    onChange={(e) => {
                      setWorktreeOnly(e.target.checked)
                      loadEvents(e.target.checked)
                    }}
                  />
                  <span>仅看当前锁定仓库事件</span>
                </label>
                <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => loadEvents(worktreeOnly)}>
                  <RefreshCw size={11} className={eventsLoading ? 'fd-spin' : ''} />
                  <span>刷新</span>
                </button>
              </div>
              {eventsLoading ? (
                <div className="fd-inspector-empty">正在加载事件库…</div>
              ) : (eventsData?.events || []).length === 0 ? (
                <div className="fd-inspector-empty">
                  {worktreeOnly ? '当前锁定仓库暂无事件记录。' : '当前工单暂无事件记录。'}
                </div>
              ) : (
                <div className="fd-events-list">
                  {[...(eventsData?.events || [])].reverse().slice(0, 80).map((ev: any) => {
                    const { desc, verdictTone, label } = formatEventDescription(ev)
                    const p = ev.payload || {}
                    return (
                      <div key={ev.seq} className="fd-event-row">
                        <span className="fd-event-seq mono tnum">#{ev.seq}</span>
                        <span className="fd-event-type mono" title={ev.type}>{label}</span>
                        <span className="fd-event-desc" title={desc}>
                          {typeof ev.type === 'string' && ev.type.startsWith('judge.') && p.status && (
                            <span className={`fd-event-verdict mono ${verdictTone}`}>{p.status}</span>
                          )}
                          <span>{desc}</span>
                        </span>
                        <span className="fd-subtle-meta tnum">{formatRelativeTime(ev.ts)}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </Tabs.Content>

            <Tabs.Content value="memfw" className="fd-sheet-body">
              <MemoryMemfwTab
                memfwHealth={memfwHealth}
                memfwQuery={memfwQuery}
                memfwSearchedQuery={memfwSearchedQuery}
                memfwResults={memfwResults}
                memfwRetrievalHealth={memfwRetrievalHealth}
                memfwLoading={memfwLoading}
                selectedMem={selectedMem}
                selectedMemLoading={selectedMemLoading}
                handoffList={handoffList}
                pullingHandoffId={pullingHandoffId}
                onQueryChange={setMemfwQuery}
                onRefreshHealth={() => loadMemfwOverview(true)}
                onSearch={searchMemfw}
                onOpenDetail={openMemfwDetail}
                onClearDetail={() => setSelectedMem(null)}
                onPullHandoff={pullHandoff}
                onToast={onToast}
              />
            </Tabs.Content>
          </Tabs.Root>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
