import React, { useEffect, useState } from 'react'
import { Dialog, Tabs } from 'radix-ui'
import { ArrowLeft, BookOpen, Copy, Link2, RefreshCw, Save, Search, ShieldCheck, ShieldAlert, Trash2, X } from 'lucide-react'
import { callWorker, copyTextToClipboard, formatRelativeTime } from '../../../ui-shared/ipc'
import { SupervisorSnapshot } from '../lib/types'
import { MarkdownBody } from './MarkdownBody'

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
  const [memfwHealth, setMemfwHealth] = useState<any>(null)
  const [memfwQuery, setMemfwQuery] = useState('')
  const [memfwSearchedQuery, setMemfwSearchedQuery] = useState('')
  const [memfwResults, setMemfwResults] = useState<any[]>([])
  const [memfwRetrievalHealth, setMemfwRetrievalHealth] = useState<any>(null)
  const [memfwLoading, setMemfwLoading] = useState(false)
  const [selectedMem, setSelectedMem] = useState<any>(null)
  const [selectedMemLoading, setSelectedMemLoading] = useState(false)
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
      const [hRes, sRes, cRes] = await Promise.all([
        callWorker('supervisor.memfwHealth', {}, 8000).catch(() => null),
        q.trim() ? callWorker('supervisor.memfwSearch', { query: q.trim(), limit: 8 }, 12000) : Promise.resolve({ items: [], retrievalHealth: null }),
        callWorker('supervisor.memfwConversations', { projectHint: snap.activeThread?.worktreeName || '', limit: 6 }, 15000).catch(() => ({ sessions: [] }))
      ])
      if (hRes) setMemfwHealth(hRes)
      if (q.trim()) {
        setMemfwSearchedQuery(q.trim())
        setMemfwResults(sRes?.items || [])
        setMemfwRetrievalHealth(sRes?.retrievalHealth || null)
        if (sRes?.error) onToast(`检索告警：${sRes.error}`)
      } else {
        setMemfwSearchedQuery('')
      }
      if (Array.isArray(cRes?.sessions)) setHandoffList(cRes.sessions)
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
      const res = await callWorker('supervisor.memfwShow', { id, includeRelated: true }, 10000)
      if (res?.ok) {
        setSelectedMem(res)
      } else {
        onToast(`读取记忆详情失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`读取记忆详情失败：${err?.message || err}`)
    } finally {
      setSelectedMemLoading(false)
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
        { sessionId: s.sessionId || s.id, app: s.app || '', project: s.project || '', title: s.title || '' },
        15000
      )
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已导入跨 App 会话交接包')
      onOpenChange(false)
    } catch (err: any) {
      onToast(`导入交接包失败：${err?.message || err}`)
    }
  }

  const privacyAudit = memfwHealth?.privacyAudit || null
  const privacyAffected = Number(privacyAudit?.affectedCount || 0)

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
              <Tabs.Trigger value="memfw" className="fd-rail-tab">
                memfw {memfwHealth?.version ? `v${memfwHealth.version}` : '长期记忆'}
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
              {memfwHealth && (
                <div className="fd-memfw-health">
                  <div className="fd-row-gap">
                    <span className={`fd-status-pill ${memfwHealth.ok ? 'tone-ok' : 'tone-danger'}`}>
                      memfw {memfwHealth.version || 'CLI'}
                    </span>
                    {memfwHealth.ok && (
                      <span className="fd-subtle-meta tnum">
                        {memfwHealth.memoryDocuments || memfwHealth.memories || 0} 记忆 · {memfwHealth.changeEvents || 0} 变更
                      </span>
                    )}
                  </div>
                  {privacyAudit?.supported && (
                    <span
                      className={`fd-status-pill ${privacyAffected === 0 && privacyAudit.ok ? 'tone-ok' : 'tone-warn'}`}
                      title="memfw 0.8.3 隐私 fail-closed 审计"
                    >
                      {privacyAffected === 0 && privacyAudit.ok ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
                      <span>{privacyAudit.ok ? `隐私审计 ${privacyAffected} 异常` : privacyAudit.errorCode || '审计异常'}</span>
                    </span>
                  )}
                </div>
              )}
              {memfwHealth && !memfwHealth.ok && memfwHealth.error && (
                <div className="fd-err-banner">{memfwHealth.error}</div>
              )}

              {selectedMem ? (
                <div className="fd-memfw-detail">
                  <div className="fd-rail-section-head">
                    <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => setSelectedMem(null)}>
                      <ArrowLeft size={12} />
                      <span>返回列表</span>
                    </button>
                    <button
                      type="button"
                      className="fd-btn-ghost fd-btn-xs"
                      onClick={async () => {
                        const ok = await copyTextToClipboard(selectedMem.body || '')
                        onToast(ok ? '已复制记忆正文' : '复制失败')
                      }}
                    >
                      <Copy size={11} />
                      <span>复制正文</span>
                    </button>
                  </div>
                  <div className="fd-memfw-detail-title">{selectedMem.title}</div>
                  <div className="fd-memfw-badges">
                    <span className="fd-chip-meta mono">{selectedMem.id}</span>
                    {selectedMem.layer && <span className="fd-chip-meta">{selectedMem.layer}</span>}
                    {selectedMem.privacy && <span className="fd-chip-meta tone-accent">{selectedMem.privacy}</span>}
                    {selectedMem.tier && <span className="fd-chip-meta">{selectedMem.tier}</span>}
                    {selectedMem.updatedAt && <span className="fd-subtle-meta tnum">{formatRelativeTime(selectedMem.updatedAt)}</span>}
                  </div>
                  <div className="fd-memfw-detail-body">
                    <MarkdownBody text={selectedMem.body || '（空正文）'} />
                  </div>
                  {Array.isArray(selectedMem.related) && selectedMem.related.length > 0 && (
                    <div className="fd-memfw-related">
                      <div className="fd-rail-section-title">
                        <Link2 size={11} /> 关联记忆 ({selectedMem.related.length})
                      </div>
                      <div className="fd-memfw-list">
                        {selectedMem.related.map((r: any) => (
                          <button
                            key={r.id}
                            type="button"
                            className="fd-quota-card fd-memfw-clickable"
                            onClick={() => openMemfwDetail(r.id)}
                          >
                            <div className="fd-quota-name">{r.title}</div>
                            <div className="fd-fleet-sub mono">{r.id}</div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="fd-decision-custom">
                    <input
                      type="text"
                      className="fd-input"
                      placeholder="检索 memfw 长期记忆（支持中英文关键词）…"
                      value={memfwQuery}
                      onChange={(e) => setMemfwQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') searchMemfw(memfwQuery)
                      }}
                    />
                    <button type="button" className="fd-btn-primary fd-btn-sm" disabled={memfwLoading} onClick={() => searchMemfw(memfwQuery)}>
                      <Search size={12} />
                      <span>{memfwLoading ? '检索中…' : '检索'}</span>
                    </button>
                  </div>

                  {memfwRetrievalHealth?.mode === 'degraded' && (
                    <div className="fd-memfw-rh-note">
                      检索提示：{memfwRetrievalHealth.note || '当前以关键词检索为主'}（{(memfwRetrievalHealth.reasons || []).join(', ')}）
                    </div>
                  )}

                  {selectedMemLoading && <div className="fd-inspector-empty">正在读取记忆正文与关联边…</div>}

                  {!memfwLoading && memfwSearchedQuery && memfwResults.length === 0 && (
                    <div className="fd-inspector-empty">未找到与 “{memfwSearchedQuery}” 匹配的长期记忆，可尝试更短的关键词。</div>
                  )}

                  {memfwResults.length > 0 && (
                    <div className="fd-memfw-list">
                      {memfwResults.map((it: any) => (
                        <button
                          key={it.id}
                          type="button"
                          className="fd-quota-card fd-memfw-clickable"
                          onClick={() => openMemfwDetail(it.id)}
                        >
                          <div className="fd-quota-head">
                            <span className="fd-quota-name">{it.title || it.id}</span>
                            <div className="fd-row-gap">
                              {it.privacy && <span className="fd-chip-meta">{it.privacy}</span>}
                              {it.layer && <span className="fd-chip-meta">{it.layer}</span>}
                            </div>
                          </div>
                          {it.excerpt && <div className="fd-fleet-sub">{it.excerpt}</div>}
                          <div className="fd-memfw-item-foot">
                            <span className="mono">{it.id}</span>
                            {it.why && <span>· {it.why}</span>}
                            {it.updatedAt && <span className="tnum">· {formatRelativeTime(it.updatedAt)}</span>}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}

                  {handoffList.length > 0 && (
                    <>
                      <div className="fd-rail-section-head" style={{ marginTop: 10 }}>
                        <span className="fd-rail-section-title">跨 App 会话交接 ({handoffList.length})</span>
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
                            <div className="fd-memfw-badges">
                              <span className="fd-chip-meta">{s.app || 'app'}</span>
                              {s.project && <span className="fd-chip-meta tone-accent">{s.project}</span>}
                              {s.turns ? <span className="fd-subtle-meta tnum">{s.turns} 轮</span> : null}
                              {s.archived && <span className="fd-chip-meta">已归档</span>}
                              {s.updatedAt && <span className="fd-subtle-meta tnum">{formatRelativeTime(s.updatedAt)}</span>}
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </Tabs.Content>
          </Tabs.Root>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
