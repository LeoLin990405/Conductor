import React, { useEffect, useRef, useState } from 'react'
import { Dialog, Tabs } from 'radix-ui'
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Copy,
  FileCode2,
  FileText,
  Folder,
  Link2,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import { callWorker, copyTextToClipboard, formatRelativeTime } from '../../../ui-shared/ipc'
import { SupervisorSnapshot } from '../lib/types'
import { MarkdownBody } from './MarkdownBody'

function formatBytesHuman(bytes: number): string {
  const n = Math.max(0, Number(bytes) || 0)
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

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

  const loadMemfwOverview = async (forceHealth = false) => {
    setMemfwLoading(true)
    try {
      const [hRes, cRes] = await Promise.all([
        callWorker('supervisor.memfwHealth', { force: forceHealth }, 8000).catch(() => null),
        callWorker('supervisor.memfwConversations', { projectHint: snap.activeThread?.worktreeName || '', limit: 6 }, 15000).catch(() => ({ sessions: [] }))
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
      const sRes = await callWorker('supervisor.memfwSearch', { query: clean, limit: 8 }, 12000)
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

  const loadScratch = async () => {
    setScratchLoading(true)
    try {
      const res = await callWorker('supervisor.listScratch', { threadId }, 12000)
      setScratchData(res)
    } catch (err: any) {
      onToast(`读取产物目录失败：${err?.message || err}`)
    } finally {
      setScratchLoading(false)
    }
  }

  const openScratchDoc = async (name: string) => {
    setScratchReading(true)
    try {
      const res = await callWorker('supervisor.readScratch', { threadId, name }, 10000)
      if (res?.ok) {
        setSelectedScratch(res)
      } else {
        onToast(res?.error || '无法预览该产物')
      }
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
      const res = await callWorker('supervisor.deleteScratch', { threadId, name }, 20000)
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

  useEffect(() => {
    return () => {
      if (clearMemTimerRef.current) clearTimeout(clearMemTimerRef.current)
    }
  }, [])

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
      const res = await callWorker('supervisor.clearMemory', { threadId }, 10000)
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
      const res = await callWorker(
        'supervisor.memfwHandoff',
        { sessionId: sid, app: s.app || '', project: s.project || '', title: s.title || '' },
        15000
      )
      if (res?.snapshot) onSnapshotUpdated(res.snapshot)
      onToast('已导入跨 App 会话交接包')
      onOpenChange(false)
    } catch (err: any) {
      onToast(`导入交接包失败：${err?.message || err}`)
    } finally {
      setPullingHandoffId(null)
    }
  }

  const privacyAudit = memfwHealth?.privacyAudit || null
  const privacyAffected = Number(privacyAudit?.affectedCount || 0)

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
              <Tabs.Trigger value="events" className="fd-rail-tab">事件库 ({eventsData?.stats?.total ?? snap.activeEventStore?.stats?.total ?? 0})</Tabs.Trigger>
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
                      title={confirmClearMem ? '再点一次永久清空当前工单 memory.md' : '清空当前工单 memory.md'}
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
              <div className="fd-memfw-health">
                <div className="fd-row-gap">
                  <span className="fd-rail-section-title">
                    Scratch 产物 ({scratchData?.items?.length || 0} 项 · {formatBytesHuman(scratchData?.totalBytes || 0)})
                  </span>
                  {scratchData?.overBudget && (
                    <span className="fd-status-pill tone-warn" title="单工单 scratch 超过 500 MB，可按需清理不再需要的临时克隆或日志">
                      <AlertTriangle size={11} />
                      <span>占用偏大</span>
                    </span>
                  )}
                </div>
                <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={loadScratch} disabled={scratchLoading}>
                  <RefreshCw size={11} className={scratchLoading ? 'fd-spin' : ''} />
                  <span>刷新</span>
                </button>
              </div>
              {scratchData?.dir && <div className="fd-log-meta mono">{scratchData.dir}</div>}

              {selectedScratch ? (
                <div className="fd-memfw-detail">
                  <div className="fd-rail-section-head">
                    <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => setSelectedScratch(null)}>
                      <ArrowLeft size={12} />
                      <span>返回产物列表</span>
                    </button>
                    <div className="fd-row-gap">
                      <span className="fd-subtle-meta mono tnum">{formatBytesHuman(selectedScratch.bytes)}</span>
                      <button
                        type="button"
                        className="fd-btn-ghost fd-btn-xs"
                        onClick={async () => {
                          const ok = await copyTextToClipboard(selectedScratch.content || '')
                          onToast(ok ? '已复制产物内容' : '复制失败')
                        }}
                      >
                        <Copy size={11} />
                        <span>复制全文</span>
                      </button>
                    </div>
                  </div>
                  <div className="fd-memfw-detail-title mono">{selectedScratch.name}</div>
                  {selectedScratch.truncated && (
                    <div className="fd-memfw-rh-note">文件较大，当前仅预览前 120 KB。</div>
                  )}
                  <div className="fd-memfw-detail-body">
                    {selectedScratch.isMarkdown ? (
                      <MarkdownBody text={selectedScratch.content || ''} />
                    ) : (
                      <pre className="fd-out-pre mono">{selectedScratch.content || ''}</pre>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="fd-seg fd-seg--sm">
                    {(() => {
                      const allItems = scratchData?.items || []
                      const counts = {
                        all: allItems.length,
                        doc: allItems.filter((it: any) => it.kind === 'doc').length,
                        dir: allItems.filter((it: any) => it.kind === 'dir').length,
                        log: allItems.filter((it: any) => it.kind === 'log').length
                      }
                      return (
                        [
                          ['all', `全部 (${counts.all})`],
                          ['doc', `文档 (${counts.doc})`],
                          ['log', `日志 (${counts.log})`],
                          ['dir', `目录 (${counts.dir})`]
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          className={`fd-seg-btn${scratchFilter === id ? ' is-active' : ''}`}
                          onClick={() => setScratchFilter(id)}
                        >
                          {label}
                        </button>
                      ))
                    })()}
                  </div>

                  {scratchLoading || scratchReading ? (
                    <div className="fd-inspector-empty">{scratchReading ? '正在读取产物正文…' : '正在扫描 scratch 目录…'}</div>
                  ) : (
                    <div className="fd-memfw-list">
                      {(scratchData?.items || [])
                        .filter((it: any) => scratchFilter === 'all' || it.kind === scratchFilter)
                        .map((it: any) => {
                          const isConfirm = confirmScratchDel === it.name
                          const isBusyDel = deletingScratch === it.name
                          return (
                            <div key={it.name} className="fd-scratch-row">
                              <button
                                type="button"
                                className="fd-scratch-main"
                                disabled={it.isDir}
                                title={it.isDir ? '目录不可直接文本预览，可在右侧按需清理' : '点击预览产物全文'}
                                onClick={() => !it.isDir && openScratchDoc(it.name)}
                              >
                                {it.isDir ? (
                                  <Folder size={13} className="fd-muted-icon" />
                                ) : it.kind === 'doc' ? (
                                  <FileText size={13} className="fd-accent-icon" />
                                ) : (
                                  <FileCode2 size={13} className="fd-muted-icon" />
                                )}
                                <span className="fd-scratch-name mono">{it.name}</span>
                                <span className={`fd-chip-meta mono tnum${it.bytes >= 100 * 1024 * 1024 ? ' tone-warn' : ''}`}>
                                  {formatBytesHuman(it.bytes)}
                                </span>
                                <span className="fd-subtle-meta tnum">{formatRelativeTime(it.mtimeMs)}</span>
                              </button>
                              <button
                                type="button"
                                className={`fd-btn-ghost fd-btn-xs${isConfirm ? ' is-danger' : ''}`}
                                disabled={isBusyDel}
                                title={isConfirm ? '再点一次永久删除该 scratch 条目' : '删除此 scratch 条目释放空间'}
                                onClick={() => handleDeleteScratch(it.name)}
                              >
                                <Trash2 size={11} />
                                <span>{isBusyDel ? '清理中…' : isConfirm ? '确认删？' : '清理'}</span>
                              </button>
                            </div>
                          )
                        })}
                      {(scratchData?.items || []).filter((it: any) => scratchFilter === 'all' || it.kind === scratchFilter).length === 0 && (
                        <div className="fd-inspector-empty">当前分类下暂无 scratch 产物。</div>
                      )}
                    </div>
                  )}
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
              ) : (eventsData?.events || []).length === 0 ? (
                <div className="fd-inspector-empty">
                  {worktreeOnly ? '当前锁定仓库暂无事件记录。' : '当前工单暂无事件记录。'}
                </div>
              ) : (
                <div className="fd-events-list">
                  {[...(eventsData?.events || [])].reverse().slice(0, 80).map((ev: any) => {
                    const isJudge = typeof ev.type === 'string' && ev.type.startsWith('judge.')
                    const isSlash = ev.type === 'slash.resolved'
                    const judgeLabels: Record<string, string> = {
                      'judge.guard': '执行防护',
                      'judge.supervision': '语义监督',
                      'judge.grounding': '汇报核实',
                      'judge.memory_gate': '记忆准入'
                    }
                    const p = ev.payload || {}
                    let desc = p.title || p.userText || p.question || p.contentPreview || ''
                    if (isSlash) {
                      desc = [p.command, p.agentId, p.recommendedRole, p.recommendedExecMode, p.argsPreview]
                        .filter(Boolean)
                        .join(' · ')
                    } else if (isJudge) {
                      const prob =
                        typeof p.safeProb === 'number'
                          ? p.safeProb
                          : typeof p.topProb === 'number'
                            ? p.topProb
                            : typeof p.groundedProb === 'number'
                              ? p.groundedProb
                              : typeof p.worthSavingProb === 'number'
                                ? p.worthSavingProb
                                : null
                      const parts = [
                        p.progressState || p.action || (p.revised ? '已修订' : '') || p.role || '',
                        prob !== null ? `p=${Math.round(prob * 100)}%` : '',
                        p.latencyMs ? `${p.latencyMs}ms` : '',
                        p.advisory || p.reason || ''
                      ].filter(Boolean)
                      desc = parts.join(' · ')
                    }
                    const verdictTone =
                      p.status === 'PASS'
                        ? 'tone-ok'
                        : p.status === 'FAIL'
                          ? 'tone-danger'
                          : p.status === 'INCONCLUSIVE' || p.status === 'ERROR'
                            ? 'tone-warn'
                            : ''
                    return (
                      <div key={ev.seq} className="fd-event-row">
                        <span className="fd-event-seq mono tnum">#{ev.seq}</span>
                        <span className="fd-event-type mono" title={ev.type}>
                          {isSlash ? '斜杠派发' : isJudge ? judgeLabels[ev.type] || ev.type : ev.type}
                        </span>
                        <span className="fd-event-desc" title={desc}>
                          {isJudge && p.status && (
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
                  <div className="fd-row-gap">
                    {privacyAudit?.supported && (
                      <span
                        className={`fd-status-pill ${privacyAffected === 0 && privacyAudit.ok ? 'tone-ok' : 'tone-warn'}`}
                        title="memfw 0.8.3 隐私 fail-closed 审计"
                      >
                        {privacyAffected === 0 && privacyAudit.ok ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
                        <span>{privacyAudit.ok ? `隐私审计 ${privacyAffected} 异常` : privacyAudit.errorCode || '审计异常'}</span>
                      </span>
                    )}
                    <button
                      type="button"
                      className="fd-icon-btn"
                      title="强制刷新 memfw 健康状态与会话列表"
                      disabled={memfwLoading}
                      onClick={() => loadMemfwOverview(true)}
                    >
                      <RefreshCw size={11} className={memfwLoading ? 'fd-spin' : ''} />
                    </button>
                  </div>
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
                  {selectedMemLoading && (
                    <div className="fd-memfw-rh-note">正在读取关联记忆正文…</div>
                  )}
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
                            disabled={selectedMemLoading}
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
                        if (e.nativeEvent.isComposing) return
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
                        {handoffList.map((s: any) => {
                          const sid = String(s.sessionId || s.id || '')
                          const isPulling = pullingHandoffId === sid
                          return (
                            <div key={sid} className="fd-quota-card">
                              <div className="fd-quota-head">
                                <span className="fd-quota-name">{s.title || s.summary || s.sessionId}</span>
                                <button
                                  type="button"
                                  className="fd-btn-ghost fd-btn-xs"
                                  disabled={Boolean(pullingHandoffId)}
                                  onClick={() => pullHandoff(s)}
                                >
                                  {isPulling ? '导入中…' : '导入交接'}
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
                          )
                        })}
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
