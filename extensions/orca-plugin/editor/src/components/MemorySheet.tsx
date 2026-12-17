import React, { useEffect, useState } from 'react'
import { Dialog, Tabs } from 'radix-ui'
import { BookOpen, History, RefreshCw, Save, Search, Trash2, X } from 'lucide-react'
import { callWorker, formatRelativeTime } from '../../../ui-shared/ipc'
import { SupervisorSnapshot } from '../lib/types'

interface MemorySheetProps {
  open: boolean
  onOpenChange: (v: boolean) => void
  initialTab: 'thread' | 'events' | 'memfw'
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
  const [tab, setTab] = useState<'thread' | 'events' | 'memfw'>(initialTab)
  const [memContent, setMemContent] = useState('')
  const [memPath, setMemPath] = useState('')
  const [memLoading, setMemLoading] = useState(false)
  const [memSaving, setMemSaving] = useState(false)
  const [eventsData, setEventsData] = useState<any>(null)
  const [eventsLoading, setEventsLoading] = useState(false)
  const [worktreeOnly, setWorktreeOnly] = useState(false)
  const [memfwQuery, setMemfwQuery] = useState('')
  const [memfwResults, setMemfwResults] = useState<any[]>([])
  const [memfwLoading, setMemfwLoading] = useState(false)
  const [handoffList, setHandoffList] = useState<any[]>([])

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const loadMemory = async () => {
    setMemLoading(true)
    try {
      const res = await callWorker('supervisor.readMemory', { threadId }, 10000)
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
      const res = await callWorker('supervisor.events', { threadId, limit: 150, worktreeOnly: onlyWt }, 10000)
      setEventsData(res)
    } catch (err: any) {
      onToast(`读取事件库失败：${err?.message || err}`)
    } finally {
      setEventsLoading(false)
    }
  }

  const searchMemfw = async (q = memfwQuery) => {
    setMemfwLoading(true)
    try {
      const [sRes, cRes] = await Promise.all([
        q.trim() ? callWorker('supervisor.memfwSearch', { query: q.trim(), limit: 8 }, 12000) : Promise.resolve({ items: [] }),
        callWorker('supervisor.memfwConversations', { projectHint: snap.activeThread?.worktreeName || '', limit: 6 }, 10000).catch(() => ({ sessions: [] }))
      ])
      if (q.trim()) setMemfwResults(sRes?.items || [])
      if (Array.isArray(cRes?.sessions)) setHandoffList(cRes.sessions)
    } catch (err: any) {
      onToast(`检索 memfw 失败：${err?.message || err}`)
    } finally {
      setMemfwLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    if (tab === 'thread') loadMemory()
    else if (tab === 'events') loadEvents(worktreeOnly)
    else if (tab === 'memfw') searchMemfw(memfwQuery)
  }, [open, tab, threadId])

  const saveMemory = async () => {
    setMemSaving(true)
    try {
      const res = await callWorker('supervisor.writeMemory', { threadId, content: memContent }, 10000)
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已保存 memory.md')
    } catch (err: any) {
      onToast(`保存失败：${err?.message || err}`)
    } finally {
      setMemSaving(false)
    }
  }

  const clearMemory = async () => {
    try {
      const res = await callWorker('supervisor.clearMemory', { threadId }, 10000)
      setMemContent('')
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已清空 memory.md')
    } catch (err: any) {
      onToast(`清空失败：${err?.message || err}`)
    }
  }

  const pullHandoff = async (s: any) => {
    try {
      const res = await callWorker(
        'supervisor.memfwHandoff',
        { sessionId: s.sessionId || s.id, app: s.app || '', project: s.project || '' },
        15000
      )
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已导入跨 App 会话交接包')
      onOpenChange(false)
    } catch (err: any) {
      onToast(`导入交接包失败：${err?.message || err}`)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fd-sheet-overlay" />
        <Dialog.Content className="fd-sheet">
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
            <Tabs.List className="fd-rail-tablist">
              <Tabs.Trigger value="thread" className="fd-rail-tab">工作记忆 (memory.md)</Tabs.Trigger>
              <Tabs.Trigger value="events" className="fd-rail-tab">事件库 ({eventsData?.stats?.total ?? snap.activeEventStore?.stats?.total ?? 0})</Tabs.Trigger>
              <Tabs.Trigger value="memfw" className="fd-rail-tab">memfw 长期记忆</Tabs.Trigger>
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
                    <button type="button" className="fd-btn-ghost fd-btn-sm is-danger" onClick={clearMemory}>
                      <Trash2 size={12} />
                      <span>清空</span>
                    </button>
                    <button type="button" className="fd-btn-primary fd-btn-sm" disabled={memSaving} onClick={saveMemory}>
                      <Save size={12} />
                      <span>{memSaving ? '保存中…' : '保存 memory.md'}</span>
                    </button>
                  </div>
                </>
              )}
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
              ) : (
                <div className="fd-events-list">
                  {[...(eventsData?.events || [])].reverse().slice(0, 80).map((ev: any) => (
                    <div key={ev.seq} className="fd-event-row">
                      <span className="fd-event-seq mono tnum">#{ev.seq}</span>
                      <span className="fd-event-type mono">{ev.type}</span>
                      <span className="fd-event-desc">
                        {ev.payload?.title || ev.payload?.userText || ev.payload?.question || ev.payload?.contentPreview || ''}
                      </span>
                      <span className="fd-subtle-meta tnum">{formatRelativeTime(ev.ts)}</span>
                    </div>
                  ))}
                </div>
              )}
            </Tabs.Content>

            <Tabs.Content value="memfw" className="fd-sheet-body">
              <div className="fd-decision-custom">
                <input
                  type="text"
                  className="fd-input"
                  placeholder="检索 memfw 长期记忆…"
                  value={memfwQuery}
                  onChange={(e) => setMemfwQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') searchMemfw(memfwQuery)
                  }}
                />
                <button type="button" className="fd-btn-primary fd-btn-sm" disabled={memfwLoading} onClick={() => searchMemfw(memfwQuery)}>
                  <Search size={12} />
                  <span>检索</span>
                </button>
              </div>
              {memfwResults.length > 0 && (
                <div className="fd-memfw-list">
                  {memfwResults.map((it: any) => (
                    <div key={it.id} className="fd-quota-card">
                      <div className="fd-quota-name">{it.title || it.id}</div>
                      {it.excerpt && <div className="fd-fleet-sub">{it.excerpt}</div>}
                    </div>
                  ))}
                </div>
              )}
              {handoffList.length > 0 && (
                <>
                  <div className="fd-rail-section-head" style={{ marginTop: 12 }}>
                    <span className="fd-rail-section-title">跨 App 会话交接</span>
                  </div>
                  <div className="fd-memfw-list">
                    {handoffList.map((s: any) => (
                      <div key={s.sessionId || s.id} className="fd-quota-card">
                        <div className="fd-quota-head">
                          <span className="fd-quota-name">{s.title || s.summary || s.sessionId}</span>
                          <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => pullHandoff(s)}>
                            导入交接
                          </button>
                        </div>
                        <div className="fd-fleet-sub">{s.app || 'app'} · {s.project || ''}</div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Tabs.Content>
          </Tabs.Root>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
