import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Tabs } from 'radix-ui'
import {
  Activity,
  ArrowDown,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Database,
  Download,
  FileCode2,
  FlaskConical,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
  Terminal,
  X,
  XCircle
} from 'lucide-react'
import { callWorker, copyTextToClipboard, formatElapsed, formatResetShort } from '../../../ui-shared/ipc'
import { AgentBadge, VendorIcon } from '../../../ui-shared/VendorIcon'
import { LivePillPatch, LogSearchMatch, StepDetailData, SupervisorSnapshot, ThreadJob } from '../lib/types'
import { modelDisplayName, parseModelIdentity } from '../lib/model'

export type RailTab = 'tasks' | 'quota' | 'roles' | 'fleet'

interface RightRailProps {
  snap: SupervisorSnapshot
  tab: RailTab
  onTabChange: (t: RailTab) => void
  onClose: () => void
  selectedTaskKey: string | null
  onSelectTask: (key: string, job: ThreadJob) => void
  inspectorTab: 'trace' | 'files' | 'raw'
  onInspectorTabChange: (t: 'trace' | 'files' | 'raw') => void
  stepDetails: Record<string, { loading: boolean; data: StepDetailData | null; error: string | null }>
  livePills?: Record<string, LivePillPatch>
  onLoadStepDetail: (params: { msgId?: string | null; pillKey?: string | null; jobId?: string | null; force?: boolean }) => void
  onExtendJob: (jobId: string, sec: number) => void
  onCancelJob: (jobId: string) => void
  onCancelAllJobs: () => void
  onSavePolicy: (patch: Record<string, any>) => Promise<void>
  onProbeFleet: () => void
  probingFleet: boolean
  onDistillExperience: () => Promise<void> | void
  onPromoteRule: (ruleId: string) => Promise<void> | void
  onRejectRule: (ruleId: string) => Promise<void> | void
  onJumpToLogMatch?: (match: LogSearchMatch) => void
  onToast: (msg: string) => void
}

function LiveJobTimer({ startedAt, elapsedMs }: { startedAt?: number | null; elapsedMs?: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!startedAt) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [startedAt])
  const ms = startedAt ? Math.max(Number(elapsedMs || 0), now - startedAt) : Number(elapsedMs || 0)
  return <span className="mono tnum">{formatElapsed(ms)}</span>
}

function TasksPanel({
  snap,
  selectedTaskKey,
  onSelectTask,
  inspectorTab,
  onInspectorTabChange,
  stepDetails,
  livePills,
  onLoadStepDetail,
  onExtendJob,
  onCancelJob,
  onCancelAllJobs,
  onJumpToLogMatch,
  onToast
}: Pick<
  RightRailProps,
  | 'snap'
  | 'selectedTaskKey'
  | 'onSelectTask'
  | 'inspectorTab'
  | 'onInspectorTabChange'
  | 'stepDetails'
  | 'livePills'
  | 'onLoadStepDetail'
  | 'onExtendJob'
  | 'onCancelJob'
  | 'onCancelAllJobs'
  | 'onJumpToLogMatch'
  | 'onToast'
>) {
  const [searchQuery, setSearchQuery] = useState('')
  const [searchScope, setSearchScope] = useState<'thread' | 'all'>('thread')
  const [searchingLogs, setSearchingLogs] = useState(false)
  const [logSearchRes, setLogSearchRes] = useState<{ query: string; matches: LogSearchMatch[]; scannedSteps: number } | null>(null)
  const [rawLineFilter, setRawLineFilter] = useState('')
  const [autoFollow, setAutoFollow] = useState(true)
  const logPreRef = useRef<HTMLPreElement | null>(null)
  const programmaticScrollRef = useRef(false)
  const prevJobStatusRef = useRef<string | null>(null)
  const prevProgressTailRef = useRef<string>('')

  const jobs = (snap.threadJobs && snap.threadJobs.length > 0 ? snap.threadJobs : snap.activeJobs) || []
  const qNorm = searchQuery.trim().toLowerCase()
  const filteredJobs = qNorm
    ? jobs.filter((j) =>
        `${j.title || ''} ${j.agentLabel || ''} ${j.agentId || ''} ${j.modelUsed || ''} ${j.status || ''} ${j.error || ''}`
          .toLowerCase()
          .includes(qNorm)
      )
    : jobs
  const runningJobs = jobs.filter((j) => j.status === 'running')
  const makeKey = (j: ThreadJob) => (j.turnId && j.pillKey ? `${j.turnId}:${j.pillKey}` : j.jobId)
  const selectedJob =
    jobs.find((j) => makeKey(j) === selectedTaskKey || j.jobId === selectedTaskKey) || filteredJobs[0] || jobs[0] || null
  const selKey = selectedJob ? makeKey(selectedJob) : null
  const detailState = selKey ? stepDetails[selKey] : undefined
  const detail = detailState?.data || null
  const livePill = selKey ? livePills?.[selKey] : undefined
  const isSelectedRunning = selectedJob?.status === 'running'
  const effectiveProgressTail = livePill?.progressTail || selectedJob?.progressTail || ''

  const mergedTraceEvents = useMemo(() => {
    const fromDetail = Array.isArray(detail?.traceEvents) ? detail!.traceEvents : []
    const fromLive = Array.isArray(livePill?.traceEvents) ? livePill!.traceEvents : []
    if (fromLive.length === 0) return fromDetail
    if (fromDetail.length === 0) return fromLive
    const base = fromDetail.length >= fromLive.length ? fromDetail : fromLive
    const extra = fromDetail.length >= fromLive.length ? fromLive : fromDetail
    const seen = new Set(base.map((e) => `${e.kind || ''}|${e.label || ''}|${e.detail || ''}`))
    const out = [...base]
    for (const ev of extra) {
      const sig = `${ev.kind || ''}|${ev.label || ''}|${ev.detail || ''}`
      if (!seen.has(sig)) {
        seen.add(sig)
        out.push(ev)
      }
    }
    return out
  }, [detail?.traceEvents, livePill?.traceEvents])

  const fullRawText = detail?.output || detail?.progressTail || livePill?.progressTail || selectedJob?.progressTail || ''
  const allRawLines = useMemo(() => (fullRawText ? fullRawText.split('\n') : []), [fullRawText])
  const qf = rawLineFilter.trim().toLowerCase()
  const shownRawText = useMemo(
    () => (qf ? allRawLines.filter((l) => l.toLowerCase().includes(qf)).join('\n') : fullRawText),
    [allRawLines, fullRawText, qf]
  )

  useEffect(() => {
    setRawLineFilter('')
    setAutoFollow(true)
    prevProgressTailRef.current = ''
    prevJobStatusRef.current = selectedJob?.status || null
  }, [selKey])

  useEffect(() => {
    if (selectedJob && selKey && !detailState) {
      onLoadStepDetail({
        msgId: selectedJob.turnId || null,
        pillKey: selectedJob.pillKey || null,
        jobId: selectedJob.jobId || null
      })
    }
  }, [selKey, selectedJob, detailState, onLoadStepDetail])

  // Auto-refresh inspected step detail every 2000ms while the selected Worker is actively running
  useEffect(() => {
    if (!selectedJob || selectedJob.status !== 'running') return
    const id = setInterval(() => {
      if (document.hidden) return
      onLoadStepDetail({
        msgId: selectedJob.turnId || null,
        pillKey: selectedJob.pillKey || null,
        jobId: selectedJob.jobId || null,
        force: true
      })
    }, 2000)
    return () => clearInterval(id)
  }, [selectedJob?.status, selectedJob?.turnId, selectedJob?.pillKey, selectedJob?.jobId, onLoadStepDetail])

  // Refresh immediately when selectedJob.progressTail (or livePill.progressTail) changes while running
  useEffect(() => {
    if (!selectedJob || selectedJob.status !== 'running') return
    if (!effectiveProgressTail || effectiveProgressTail === prevProgressTailRef.current) return
    prevProgressTailRef.current = effectiveProgressTail
    onLoadStepDetail({
      msgId: selectedJob.turnId || null,
      pillKey: selectedJob.pillKey || null,
      jobId: selectedJob.jobId || null,
      force: true
    })
  }, [selectedJob?.status, selectedJob?.turnId, selectedJob?.pillKey, selectedJob?.jobId, effectiveProgressTail, onLoadStepDetail])

  // Final force refresh when transitioning from running -> settled so full persisted log replaces live tail
  useEffect(() => {
    const prevStatus = prevJobStatusRef.current
    const nextStatus = selectedJob?.status || null
    prevJobStatusRef.current = nextStatus
    if (selectedJob && prevStatus === 'running' && nextStatus && nextStatus !== 'running') {
      onLoadStepDetail({
        msgId: selectedJob.turnId || null,
        pillKey: selectedJob.pillKey || null,
        jobId: selectedJob.jobId || null,
        force: true
      })
    }
  }, [selectedJob?.status, selectedJob?.turnId, selectedJob?.pillKey, selectedJob?.jobId, onLoadStepDetail])

  const scrollLogToBottom = () => {
    const el = logPreRef.current
    if (!el) return
    programmaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false
    })
  }

  useEffect(() => {
    if (inspectorTab !== 'raw' || !autoFollow) return
    scrollLogToBottom()
  }, [shownRawText, autoFollow, inspectorTab, selKey])

  const handleLogScroll = () => {
    const el = logPreRef.current
    if (!el) return
    if (programmaticScrollRef.current) {
      programmaticScrollRef.current = false
      return
    }
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distFromBottom > 28) {
      if (autoFollow) setAutoFollow(false)
    } else if (distFromBottom <= 10) {
      if (!autoFollow) setAutoFollow(true)
    }
  }

  const runLogSearch = async (overrideScope?: 'thread' | 'all') => {
    const q = searchQuery.trim()
    if (!q) {
      setLogSearchRes(null)
      return
    }
    const sc = overrideScope || searchScope
    setSearchingLogs(true)
    try {
      const res = await callWorker(
        'supervisor.searchLogs',
        { query: q, threadId: snap.activeThread?.id || null, scope: sc, limit: 25 },
        10000
      )
      if (res?.ok) {
        setLogSearchRes({ query: q, matches: res.matches || [], scannedSteps: Number(res.scannedSteps || 0) })
      } else {
        onToast(`日志检索失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`日志检索失败：${err?.message || err}`)
    } finally {
      setSearchingLogs(false)
    }
  }

  return (
    <div className="fd-tasks-split">
      <div className="fd-rail-section-head">
        <span className="fd-rail-section-title">
          {runningJobs.length > 0 ? `运行中 ${runningJobs.length} · 共 ${jobs.length}` : `本对话任务 (${jobs.length})`}
        </span>
        {runningJobs.length > 0 && (
          <button type="button" className="fd-btn-ghost fd-btn-xs is-danger" onClick={onCancelAllJobs}>
            一键全停
          </button>
        )}
      </div>

      <div className="fd-task-search-bar">
        <div className="fd-task-search-input-wrap">
          <Search size={12} className="fd-muted-icon" />
          <input
            type="text"
            data-task-search="1"
            className="fd-task-search-input"
            placeholder="筛选任务或 Enter 搜全量日志 (⌘K)"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value)
              if (!e.target.value.trim()) setLogSearchRes(null)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') {
                e.preventDefault()
                runLogSearch()
              } else if (e.key === 'Escape') {
                setSearchQuery('')
                setLogSearchRes(null)
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="fd-task-search-clear"
              title="清空搜索"
              onClick={() => {
                setSearchQuery('')
                setLogSearchRes(null)
              }}
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button
          type="button"
          className={`fd-btn-ghost fd-btn-xs${searchScope === 'all' ? ' is-active' : ''}`}
          title="切换搜本对话 / 搜全部历史工单日志"
          onClick={() => {
            const next = searchScope === 'thread' ? 'all' : 'thread'
            setSearchScope(next)
            if (searchQuery.trim()) runLogSearch(next)
          }}
        >
          {searchScope === 'all' ? '全部' : '本对话'}
        </button>
        <button
          type="button"
          className="fd-btn-ghost fd-btn-xs"
          disabled={!searchQuery.trim() || searchingLogs}
          onClick={() => runLogSearch()}
        >
          {searchingLogs ? '检索…' : '搜日志'}
        </button>
      </div>

      {logSearchRes && (
        <div className="fd-log-hits">
          <div className="fd-log-hits-head">
            <span>
              日志命中 {logSearchRes.matches.length} 条（扫描 {logSearchRes.scannedSteps} 步）
            </span>
            <button type="button" className="fd-link-btn" onClick={() => setLogSearchRes(null)}>
              收起
            </button>
          </div>
          {logSearchRes.matches.length === 0 ? (
            <div className="fd-log-hit-empty">未在完整输出、轨迹或落盘日志中找到 “{logSearchRes.query}”</div>
          ) : (
            <div className="fd-log-hits-list">
              {logSearchRes.matches.map((m, i) => (
                <button
                  key={`${m.threadId}-${m.msgId}-${m.pillKey}-${i}`}
                  type="button"
                  className="fd-log-hit-row"
                  onClick={() => {
                    if (onJumpToLogMatch) {
                      onJumpToLogMatch(m)
                    } else {
                      const hitJob = jobs.find((j) => (j.turnId === m.msgId && j.pillKey === m.pillKey) || (m.jobId && j.jobId === m.jobId))
                      if (hitJob) {
                        onSelectTask(makeKey(hitJob), hitJob)
                        onInspectorTabChange(m.source === 'trace' ? 'trace' : 'raw')
                      }
                    }
                  }}
                >
                  <div className="fd-log-hit-top">
                    <span className="fd-log-hit-src mono">{m.source}:{m.lineNo}</span>
                    <span className="fd-log-hit-title">{m.title}</span>
                    {searchScope === 'all' && m.threadId !== snap.activeThread?.id && (
                      <span className="fd-chip-meta">{m.threadTitle.slice(0, 12)}</span>
                    )}
                  </div>
                  <div className="fd-log-hit-snip mono">{m.snippet}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {filteredJobs.length === 0 ? (
        <div className="fd-rail-empty">
          {jobs.length === 0
            ? '当前对话暂无后台 Worker 任务。派发专业 Agent 后，所有并行任务进度、实时轨迹与完整日志都会常驻在这里，不干扰左侧对话。'
            : '当前筛选无匹配任务，可按 Enter 在 Worker 全量日志中检索。'}
        </div>
      ) : (
        <div className="fd-tasks-list">
          {filteredJobs.map((j) => {
            const k = makeKey(j)
            const isSel = k === selKey
            const isLive = j.status === 'running'
            return (
              <div
                key={k}
                role="button"
                tabIndex={0}
                className={`fd-job-card is-${j.status}${isSel ? ' is-selected' : ''}`}
                onClick={() => onSelectTask(k, j)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelectTask(k, j)
                  }
                }}
              >
                <div className="fd-job-card-top">
                  <span className={`fd-job-status-icon is-${j.status}`}>
                    {isLive ? (
                      <Loader2 size={12} className="fd-spin" />
                    ) : j.status === 'done' ? (
                      <CheckCircle2 size={12} />
                    ) : (
                      <XCircle size={12} />
                    )}
                  </span>
                  <span className="fd-job-title">{j.title || '后台任务'}</span>
                  <span className="fd-job-dur">
                    {isLive ? (
                      <LiveJobTimer startedAt={j.startedAt} elapsedMs={j.elapsedMs} />
                    ) : (
                      <span className="mono tnum">{formatElapsed(j.elapsedMs)}</span>
                    )}
                  </span>
                </div>

                <div className="fd-job-meta">
                  <AgentBadge agentId={j.agentId} agentLabel={j.agentLabel} vendor={j.vendor} size={12} />
                  {j.modelUsed && (
                    <span className="fd-chip-meta mono" title={j.modelSource ? `实际模型来源: ${j.modelSource}` : undefined}>
                      {(j.modelProvider || parseModelIdentity(j.modelUsed)?.provider) && (
                        <span className="fd-model-provider">{j.modelProvider || parseModelIdentity(j.modelUsed)?.provider}/</span>
                      )}
                      {modelDisplayName(j.modelUsed)}
                    </span>
                  )}
                  {isLive && (j.procCount || 1) > 1 && (
                    <span className="fd-chip-meta tone-accent tnum">{j.procCount} 子进程</span>
                  )}
                  {(j.changedFileCount || 0) > 0 && (
                    <span className="fd-chip-meta tnum">{j.changedFileCount} 改动</span>
                  )}
                </div>

                {isLive && j.progressTail && (
                  <div className="fd-job-tail mono">{j.progressTail.split('\n').at(-1)}</div>
                )}
                {!isLive && j.error && <div className="fd-job-err">{j.error}</div>}

                {isLive && (
                  <div className="fd-job-actions">
                    <span
                      className={`fd-chip-meta${j.activityState === 'idle_warn' ? ' tone-warn' : ' tone-ok'}`}
                      title="事件驱动活性监控：有 CPU/子进程/文件增量时自动保活，连续 90s 无活性自动触发 job.stalled 换厂重派"
                    >
                      {j.livenessLabel || ((j.procCount || 1) > 1 ? `活跃 · ${j.procCount} 子进程` : '活性保活')}
                    </span>
                    <button
                      type="button"
                      className="fd-btn-ghost fd-btn-xs is-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        onCancelJob(j.jobId)
                      }}
                    >
                      <Square size={10} />
                      <span>停止</span>
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {selectedJob && (
        <div className="fd-inspector">
          <div className="fd-inspector-head">
            <div className="fd-inspector-title-row">
              <span className="fd-inspector-title">{selectedJob.title || '任务详情'}</span>
              {selectedJob.modelUsed && (
                <span className="fd-chip-meta mono" title={selectedJob.modelSource ? `实际模型来源: ${selectedJob.modelSource}` : undefined}>
                  {(selectedJob.modelProvider || parseModelIdentity(selectedJob.modelUsed)?.provider) && (
                    <span className="fd-model-provider">{selectedJob.modelProvider || parseModelIdentity(selectedJob.modelUsed)?.provider}/</span>
                  )}
                  {modelDisplayName(selectedJob.modelUsed)}
                </span>
              )}
            </div>
            <div className="fd-inspector-bar">
              <div className="fd-seg fd-seg--sm">
                <button
                  type="button"
                  className={`fd-seg-btn${inspectorTab === 'trace' ? ' is-active' : ''}`}
                  onClick={() => onInspectorTabChange('trace')}
                >
                  <Activity size={11} />
                  <span>轨迹 ({mergedTraceEvents.length > 0 ? mergedTraceEvents.length : (detail ? 0 : selectedJob.traceCount ?? 0)})</span>
                </button>
                <button
                  type="button"
                  className={`fd-seg-btn${inspectorTab === 'files' ? ' is-active' : ''}`}
                  onClick={() => onInspectorTabChange('files')}
                >
                  <FileCode2 size={11} />
                  <span>改动 ({detail?.changedFiles?.length ?? selectedJob.changedFileCount ?? 0})</span>
                </button>
                <button
                  type="button"
                  className={`fd-seg-btn${inspectorTab === 'raw' ? ' is-active' : ''}`}
                  onClick={() => onInspectorTabChange('raw')}
                >
                  <Terminal size={11} />
                  <span>日志</span>
                </button>
              </div>

              <div className="fd-row-gap">
                {fullRawText && (
                  <button
                    type="button"
                    className="fd-icon-btn"
                    title="复制完整输出"
                    onClick={async () => {
                      const ok = await copyTextToClipboard(fullRawText)
                      onToast(ok ? '已复制任务输出' : '复制失败')
                    }}
                  >
                    <Copy size={12} />
                  </button>
                )}
                <button
                  type="button"
                  className="fd-icon-btn"
                  title="刷新任务详情"
                  onClick={() =>
                    onLoadStepDetail({
                      msgId: selectedJob.turnId || null,
                      pillKey: selectedJob.pillKey || null,
                      jobId: selectedJob.jobId || null,
                      force: true
                    })
                  }
                >
                  <RefreshCw size={12} className={detailState?.loading ? 'fd-spin' : ''} />
                </button>
              </div>
            </div>
          </div>

          <div className={`fd-inspector-body${inspectorTab === 'raw' ? ' is-raw-mode' : ''}`}>
            {!detailState || (detailState.loading && !detail && !fullRawText && mergedTraceEvents.length === 0) ? (
              <div className="fd-inspector-empty">正在按需加载任务详情…</div>
            ) : detailState.error && !detail && !fullRawText && mergedTraceEvents.length === 0 ? (
              <div className="fd-err-banner">详情加载失败：{detailState.error}</div>
            ) : inspectorTab === 'trace' ? (
              mergedTraceEvents.length > 0 ? (
                <div className="fd-trace-wrap">
                  <div className="fd-trace-list mono">
                    {mergedTraceEvents.map((ev, idx) => (
                      <div key={idx} className={`fd-trace-row is-${ev.kind || 'meta'}`}>
                        <span className="fd-trace-kind">{ev.label || ev.kind}</span>
                        <span className="fd-trace-detail">{ev.detail}</span>
                      </div>
                    ))}
                  </div>
                  {isSelectedRunning && (
                    <div className="fd-trace-live-footer">
                      <span className="fd-live-dot tone-ok is-pulse" />
                      <span>实时更新中…</span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="fd-trace-wrap">
                  <div className="fd-inspector-empty">
                    {isSelectedRunning
                      ? '正在等待首个工具调用轨迹（Bash / Read / Edit / MCP）…'
                      : '暂无结构化轨迹，可切到「日志」查看完整输出。'}
                  </div>
                  {isSelectedRunning && (
                    <div className="fd-trace-live-footer">
                      <span className="fd-live-dot tone-ok is-pulse" />
                      <span>实时更新中…</span>
                    </div>
                  )}
                </div>
              )
            ) : inspectorTab === 'files' ? (
              (detail?.changedFiles || []).length > 0 ? (
                <div className="fd-files-list mono">
                  {detail!.changedFiles.map((f, idx) => (
                    <div key={idx} className="fd-file-row">
                      <span className="fd-file-st">{String(f.status || 'M').slice(0, 2)}</span>
                      <span className="fd-file-path">{f.path}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="fd-inspector-empty">本步骤未检测到工作区代码改动。</div>
              )
            ) : (
              <div className="fd-raw-log">
                {isSelectedRunning && (
                  <div className="fd-live-log-strip">
                    <div className="fd-live-log-status">
                      <span className="fd-live-dot tone-ok is-pulse" />
                      <span className="fd-live-log-badge">实时运行中 · LIVE</span>
                      <span className="fd-subtle-meta mono tnum">{allRawLines.length} 行</span>
                    </div>
                    <button
                      type="button"
                      className={`fd-btn-ghost fd-btn-xs${autoFollow ? ' is-active' : ''}`}
                      onClick={() => {
                        const next = !autoFollow
                        setAutoFollow(next)
                        if (next) scrollLogToBottom()
                      }}
                      title={autoFollow ? '已开启自动滚底（向上滚动会自动暂停）' : '点击开启自动滚底'}
                    >
                      <span>自动滚底</span>
                    </button>
                  </div>
                )}
                {detail?.failoverNote && (
                  <div className="fd-memfw-rh-note">换厂容灾：{detail.failoverNote}</div>
                )}
                {detail?.outputFilePath && <div className="fd-log-meta mono">自动落盘：{detail.outputFilePath}</div>}
                {detail?.logPath && <div className="fd-log-meta mono">日志文件：{detail.logPath}</div>}
                {detail?.isLiveLog && detail?.metaLogPath && !detail?.logPath && (
                  <div className="fd-log-meta mono">实时日志：{detail.metaLogPath}</div>
                )}
                {detail?.command && <pre className="fd-cmd-pre mono">$ {detail.command}</pre>}
                {(() => {
                  const hitCount = qf ? (shownRawText ? shownRawText.split('\n').length : 0) : allRawLines.length
                  return (
                    <>
                      {allRawLines.length > 18 && (
                        <div className="fd-task-search-input-wrap">
                          <Search size={11} className="fd-muted-icon" />
                          <input
                            type="text"
                            className="fd-task-search-input"
                            placeholder={`筛选本步日志行（共 ${allRawLines.length} 行）…`}
                            value={rawLineFilter}
                            onChange={(e) => setRawLineFilter(e.target.value)}
                          />
                          {qf && (
                            <span className="fd-subtle-meta mono tnum">
                              {hitCount}/{allRawLines.length}
                            </span>
                          )}
                          {rawLineFilter && (
                            <button
                              type="button"
                              className="fd-task-search-clear"
                              onClick={() => setRawLineFilter('')}
                              title="清空行筛选"
                            >
                              <X size={11} />
                            </button>
                          )}
                        </div>
                      )}
                      <div className="fd-raw-log-viewport">
                        <pre
                          ref={logPreRef}
                          className="fd-out-pre mono"
                          onScroll={handleLogScroll}
                        >
                          {shownRawText ||
                            (qf
                              ? `本步日志中无包含 “${rawLineFilter.trim()}” 的行`
                              : isSelectedRunning
                                ? 'Worker 已启动，正在等待实时输出…'
                                : '暂无输出内容')}
                        </pre>
                        {isSelectedRunning && !autoFollow && allRawLines.length > 0 && (
                          <button
                            type="button"
                            className="fd-log-jump-bottom"
                            onClick={() => {
                              setAutoFollow(true)
                              scrollLogToBottom()
                            }}
                          >
                            <ArrowDown size={11} />
                            <span>回到底部</span>
                          </button>
                        )}
                      </div>
                    </>
                  )
                })()}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function QuotaPanel({ snap }: { snap: SupervisorSnapshot }) {
  const [showAll, setShowAll] = useState(false)
  const roster = [...(snap.roster || [])].sort((a: any, b: any) => {
    if (Boolean(a.available) !== Boolean(b.available)) return a.available ? -1 : 1
    return Number(b.remainingPct ?? 50) - Number(a.remainingPct ?? 50)
  })
  const active = roster.filter((a: any) => a.available)
  const visible = showAll ? roster : active
  const breaker = snap.circuitBreaker || {}

  return (
    <div className="fd-rail-scroll">
      <div className="fd-rail-section-head">
        <span className="fd-rail-section-title">CodexBar 实时额度池 ({active.length})</span>
        <span className="fd-subtle-meta">已用≥{snap.policy?.quotaHardStopPct ?? 95}%熔断</span>
      </div>
      {breaker.tripped && <div className="fd-err-banner">额度熔断：{breaker.reason || '已触发'}</div>}
      <div className="fd-quota-list">
        {visible.map((a: any) => {
          const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
          const wins = Array.isArray(a.quotaWindows) ? a.quotaWindows : []
          const cd = snap.infraCooldowns?.[String(a.id || '').toLowerCase()]
          const cdMins = cd ? Math.max(1, Math.ceil(Number(cd.remainingSec || 60) / 60)) : 0
          const tone = a.depleted ? 'danger' : cd || (rem !== null && rem <= 20) ? 'warn' : 'ok'
          const offlineLabel = a.id === 'local-qwen' ? '离线' : '未装'
          return (
            <div key={a.id} className={`fd-quota-card${!a.available ? ' is-dim' : ''}`}>
              <div className="fd-quota-head">
                <div className="fd-row-gap">
                  <VendorIcon agentId={a.id} vendor={a.vendor} size={14} />
                  <span className="fd-quota-name">{a.label}</span>
                  {cd && (
                    <span
                      className="fd-chip-meta tone-warn"
                      title={`近 10 分钟基础故障 ${cd.count} 次（剩余冷却约 ${cdMins} 分钟，派发自动降权）${cd.reason ? `：${cd.reason}` : ''}`}
                    >
                      冷却 {cdMins}m
                    </span>
                  )}
                </div>
                <span className={`fd-quota-pct tone-${tone} mono tnum`}>
                  {!a.available ? offlineLabel : rem !== null ? `${rem}%` : '就绪'}
                </span>
              </div>
              {cd && (
                <div className="fd-quota-cd-note" title={cd.reason || undefined}>
                  近10分故障 {cd.count} 次 · 派发降权{cd.reason ? ` · ${cd.reason}` : ''}
                </div>
              )}
              {wins.length > 0 ? (
                <div className="fd-quota-wins">
                  {wins.slice(0, 4).map((w: any, wi: number) => {
                    const p = Math.max(0, Math.min(100, Number(w.remainingPct ?? 0)))
                    const wTone = p <= 10 ? 'danger' : p <= 25 ? 'warn' : 'ok'
                    return (
                      <div key={wi} className="fd-quota-win-row">
                        <span className="fd-quota-win-label">{w.label || w.name}</span>
                        <div className="fd-bar-track">
                          <div className={`fd-bar-fill tone-${wTone}`} style={{ width: `${p}%` }} />
                        </div>
                        <span className="fd-quota-win-val mono tnum">{p}%</span>
                        <span className="fd-quota-win-reset">{formatResetShort(w.resetsAt)}</span>
                      </div>
                    )
                  })}
                </div>
              ) : (
                rem !== null && (
                  <div className="fd-bar-track">
                    <div className={`fd-bar-fill tone-${tone}`} style={{ width: `${Math.max(0, Math.min(100, rem))}%` }} />
                  </div>
                )
              )}
            </div>
          )
        })}
      </div>
      {roster.length > active.length && (
        <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => setShowAll(!showAll)}>
          {showAll ? '仅看可用模型' : `显示离线/未装 (${roster.length - active.length})`}
        </button>
      )}
    </div>
  )
}

function RolesPanel({
  snap,
  onSavePolicy,
  onDistillExperience,
  onPromoteRule,
  onRejectRule,
  onToast
}: Pick<RightRailProps, 'snap' | 'onSavePolicy' | 'onDistillExperience' | 'onPromoteRule' | 'onRejectRule' | 'onToast'>) {
  const [subTab, setSubTab] = useState<'roles' | 'engine'>('roles')
  const [confirmReset, setConfirmReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [distilling, setDistilling] = useState(false)
  const [exportingDs, setExportingDs] = useState(false)
  const [probingModel, setProbingModel] = useState(false)
  const [probeResult, setProbeResult] = useState<any | null>(null)
  const [busyRuleId, setBusyRuleId] = useState<string | null>(null)
  const [confirmRejectId, setConfirmRejectId] = useState<string | null>(null)
  const [eddLoading, setEddLoading] = useState<string | null>(null)
  const [eddReport, setEddReport] = useState<any | null>(null)
  const [applyingThresh, setApplyingThresh] = useState(false)
  const [cliOpen, setCliOpen] = useState(false)
  const [cliLoading, setCliLoading] = useState(false)
  const [cliMatrix, setCliMatrix] = useState<any | null>(null)
  const [knowledgeStat, setKnowledgeStat] = useState<any | null>(null)
  const [okfBusy, setOkfBusy] = useState<string | null>(null)
  const [abBusyRuleId, setAbBusyRuleId] = useState<string | null>(null)
  const [abReports, setAbReports] = useState<Record<string, any>>({})
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rejectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const activeWorktreePath = snap.activeThread?.worktreePath || snap.activeWorktreePath || ''
  const activeProjectId =
    snap.activeThread?.projectName ||
    snap.activeThread?.worktreeName ||
    (activeWorktreePath ? activeWorktreePath.split(/[\\/]/).filter(Boolean).pop() : '') ||
    'conductor'

  const refreshKnowledgeStatus = async () => {
    try {
      const res = await callWorker(
        'supervisor.knowledgeStatus',
        { projectId: activeProjectId, repoPath: activeWorktreePath },
        8000
      )
      if (res?.ok) setKnowledgeStat(res)
    } catch {
      // fail-open
    }
  }

  useEffect(() => {
    if (subTab === 'engine') {
      void refreshKnowledgeStatus()
    }
  }, [subTab, activeProjectId, activeWorktreePath])

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
      if (rejectTimerRef.current) clearTimeout(rejectTimerRef.current)
    }
  }, [])

  const roster = (snap.roster || []).filter((a: any) => a.available)
  const policy = snap.policy || {}
  const bindings = policy.roleBindings || {}
  const profiles = policy.roleProfiles || {}
  const roles = [
    { id: 'architect', label: '架构规划 (architect)' },
    { id: 'implement', label: '编码实现 (implement)' },
    { id: 'review', label: '跨厂审查 (review)' },
    { id: 'research', label: '只读调研 (research)' },
    { id: 'debug', label: '故障排查 (debug)' }
  ]
  const exp = snap.experience || {}
  const rules = exp.playbook?.rules || []

  const handleResetRoles = async () => {
    if (resetting) return
    if (!confirmReset) {
      setConfirmReset(true)
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
      resetTimerRef.current = setTimeout(() => {
        setConfirmReset(false)
        resetTimerRef.current = null
      }, 3200)
      return
    }
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current)
      resetTimerRef.current = null
    }
    setConfirmReset(false)
    setResetting(true)
    try {
      await onSavePolicy({ reset: true })
    } finally {
      setResetting(false)
    }
  }

  const handleDistill = async () => {
    if (distilling) return
    setDistilling(true)
    try {
      await onDistillExperience()
    } finally {
      setDistilling(false)
    }
  }

  const handleProbeDecision = async () => {
    if (probingModel) return
    setProbingModel(true)
    try {
      const res = await callWorker('supervisor.probeDecisionModel', {}, 15000)
      setProbeResult(res)
      if (res?.ok) {
        onToast(`决策模型在线：${res.activeEngine || 'SystemOne'} (${res.latencyMs ?? 0}ms)`)
      } else {
        onToast(`决策模型探测降级：${res?.fallbackReason || res?.error || '已回退本地 Bandit'}`)
      }
    } catch (err: any) {
      onToast(`决策模型探测失败：${err?.message || err}`)
    } finally {
      setProbingModel(false)
    }
  }

  const handleExportDataset = async () => {
    if (exportingDs) return
    setExportingDs(true)
    try {
      const res = await callWorker('supervisor.exportDecisionDataset', {}, 12000)
      if (res?.ok) {
        onToast(`已导出 ${res.count ?? res.exported ?? 0} 条 FuguNano 决策样本`)
      } else {
        onToast(res?.error || '暂无可导出的已验证样本')
      }
    } catch (err: any) {
      onToast(`导出样本失败：${err?.message || err}`)
    } finally {
      setExportingDs(false)
    }
  }

  const handleCompileOkf = async () => {
    if (okfBusy) return
    setOkfBusy('compile')
    try {
      const res = await callWorker(
        'supervisor.compileProjectOkf',
        { projectId: activeProjectId, projectName: activeProjectId, repoPath: activeWorktreePath },
        20000
      )
      if (res?.ok) {
        const vl = res.validation?.vaultLint?.ok ? 'vault-lint ✓' : 'OKF ✓'
        const ml = res.validation?.memfwLint?.ok ? 'memfw-lint ✓' : ''
        onToast(`已编译 ${res.noteCount || 0} 张三层 OKF 口径卡（${[vl, ml].filter(Boolean).join(' · ')}）`)
        await refreshKnowledgeStatus()
      } else {
        onToast(`OKF 编译失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`OKF 编译异常：${err?.message || err}`)
    } finally {
      setOkfBusy(null)
    }
  }

  const handleStageOkf = async () => {
    if (okfBusy) return
    setOkfBusy('stage')
    try {
      const res = await callWorker(
        'supervisor.stageOkfCandidates',
        { projectId: activeProjectId },
        15000
      )
      if (res?.ok) {
        const staged = res.result?.staged ?? res.result?.imported ?? res.result?.candidates ?? 0
        onToast(`已通过核实盾牌送入 memfw 候选审阅区（${staged} 条待审，不直写权威库）`)
      } else {
        onToast(`送审 memfw 失败：${res?.error || '请先编译 OKF 口径包'}`)
      }
    } catch (err: any) {
      onToast(`送审 memfw 异常：${err?.message || err}`)
    } finally {
      setOkfBusy(null)
    }
  }

  const handleExportOkfGraph = async () => {
    if (okfBusy) return
    setOkfBusy('graph')
    try {
      const res = await callWorker(
        'supervisor.exportOkfGraph',
        { projectId: activeProjectId },
        15000
      )
      if (res?.ok && res.htmlPath) {
        await copyTextToClipboard(res.htmlPath)
        onToast(`已导出 3D WebGL 知识图谱（路径已复制）`)
        await refreshKnowledgeStatus()
      } else {
        onToast(`导出 3D 图谱失败：${res?.error || '请先编译 OKF 口径包'}`)
      }
    } catch (err: any) {
      onToast(`导出 3D 图谱异常：${err?.message || err}`)
    } finally {
      setOkfBusy(null)
    }
  }

  const handleRunAbRegression = async (ruleId?: string) => {
    const key = ruleId || '__global__'
    if (abBusyRuleId) return
    setAbBusyRuleId(key)
    try {
      const res = await callWorker(
        'supervisor.runAbRegression',
        { ruleId: ruleId || null, usePromptfoo: true },
        35000
      )
      if (res?.ok) {
        setAbReports((prev) => ({ ...prev, [key]: res }))
        const eng = res.engine === 'promptfoo' ? 'Promptfoo' : '内置引擎'
        onToast(
          `${eng} A/B 复验：${res.baseline?.accuracyRate ?? 0}% → ${res.candidate?.accuracyRate ?? 0}%（修复 ${res.delta?.fixes ?? 0} / 回退 ${res.delta?.regressions ?? 0}）`
        )
      } else {
        onToast(`A/B 复验失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`A/B 复验异常：${err?.message || err}`)
    } finally {
      setAbBusyRuleId(null)
    }
  }

  const curBackend = String(policy.decisionBackend || 'local-bandit').toLowerCase()
  const curEndpoint = String(policy.decisionEndpoint || '')
  const curDecisionModel = String(policy.decisionModel || '')
  const isLemonModel = /lemon/i.test(curDecisionModel)
  const isSystemOneActive = curBackend !== 'local-bandit' && /\/systemone/i.test(curEndpoint)
  const activePreset =
    curBackend === 'local-bandit' ? 'bandit' : isLemonModel ? 'lemon' : 'nemotron'
  const curHarness = {
    contextReadiness: policy.decisionHarness?.contextReadiness || 'shadow',
    guard: policy.decisionHarness?.guard || 'shadow',
    supervision: policy.decisionHarness?.supervision || 'shadow',
    grounding: policy.decisionHarness?.grounding || 'shadow',
    memoryGate: policy.decisionHarness?.memoryGate || 'shadow'
  }
  const harnessGates = [
    { key: 'contextReadiness' as const, label: '资料完备', allowEnforce: true },
    { key: 'guard' as const, label: '执行防护', allowEnforce: true },
    { key: 'supervision' as const, label: '语义监督', allowEnforce: false },
    { key: 'grounding' as const, label: '汇报核实', allowEnforce: true },
    { key: 'memoryGate' as const, label: '记忆准入', allowEnforce: true }
  ]
  const gateLabels: Record<string, string> = { off: '关', shadow: '观察', enforce: '拦截' }

  const runEddEval = async (mode: 'offline' | 'live' | 'events') => {
    if (eddLoading) return
    setEddLoading(mode)
    try {
      const res = await callWorker(
        'supervisor.runEddEval',
        { mode, threadId: snap.activeThread?.id || null, gateMode: 'shadow' },
        mode === 'live' ? 45000 : 12000
      )
      if (res?.ok) {
        setEddReport(res)
        const acc = res.metrics?.accuracy != null ? `${Math.round(res.metrics.accuracy * 100)}%` : '-'
        onToast(
          `EDD ${mode === 'live' ? '实机评测' : mode === 'events' ? '工单审计' : '离线回归'}完成：${res.metrics?.decided ?? 0}/${res.metrics?.total ?? 0}（准确率 ${acc}）`
        )
      } else {
        onToast(`EDD 评测失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`EDD 评测异常：${err?.message || err}`)
    } finally {
      setEddLoading(null)
    }
  }

  const applyCalibratedThresholds = async () => {
    if (applyingThresh || !eddReport?.calibration) return
    const nextThresholds: Record<string, { pass: number; fail: number }> = {}
    for (const gate of ['guard', 'supervision', 'grounding', 'memoryGate']) {
      const c = eddReport.calibration?.[gate]
      if (c && Number.isFinite(c.recommendedPass) && Number.isFinite(c.recommendedFail) && c.recommendedFail < c.recommendedPass) {
        nextThresholds[gate] = { pass: Number(c.recommendedPass), fail: Number(c.recommendedFail) }
      }
    }
    if (Object.keys(nextThresholds).length === 0) {
      onToast('当前报告无可应用的有效校准阈值')
      return
    }
    setApplyingThresh(true)
    try {
      await onSavePolicy({ decisionHarness: { thresholds: nextThresholds } })
      onToast(`已将 ${Object.keys(nextThresholds).length} 道护栏校准阈值写入策略`)
    } finally {
      setApplyingThresh(false)
    }
  }

  const toggleCliMatrix = async () => {
    const next = !cliOpen
    setCliOpen(next)
    if (next && !cliMatrix && !cliLoading) {
      setCliLoading(true)
      try {
        const res = await callWorker('supervisor.cliCapabilities', {}, 8000)
        if (res?.ok && res.matrix) setCliMatrix(res.matrix)
        else onToast(`加载 CLI 能力矩阵失败：${res?.error || '未知错误'}`)
      } catch (err: any) {
        onToast(`加载 CLI 能力矩阵失败：${err?.message || err}`)
      } finally {
        setCliLoading(false)
      }
    }
  }

  const handlePromote = async (ruleId: string) => {
    if (busyRuleId) return
    setBusyRuleId(ruleId)
    try {
      await onPromoteRule(ruleId)
    } finally {
      setBusyRuleId(null)
    }
  }

  const handleReject = async (ruleId: string) => {
    if (busyRuleId) return
    if (confirmRejectId !== ruleId) {
      setConfirmRejectId(ruleId)
      if (rejectTimerRef.current) clearTimeout(rejectTimerRef.current)
      rejectTimerRef.current = setTimeout(() => {
        setConfirmRejectId((cur) => (cur === ruleId ? null : cur))
        rejectTimerRef.current = null
      }, 3200)
      return
    }
    if (rejectTimerRef.current) {
      clearTimeout(rejectTimerRef.current)
      rejectTimerRef.current = null
    }
    setConfirmRejectId(null)
    setBusyRuleId(ruleId)
    try {
      await onRejectRule(ruleId)
    } finally {
      setBusyRuleId(null)
    }
  }

  return (
    <div className="fd-rail-scroll">
      <div className="fd-subseg" role="tablist" aria-label="配队与决策视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'roles'}
          className={`fd-subseg-btn${subTab === 'roles' ? ' is-active' : ''}`}
          onClick={() => setSubTab('roles')}
        >
          <Sliders size={11} />
          <span>角色配队 &amp; CLI</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'engine'}
          className={`fd-subseg-btn${subTab === 'engine' ? ' is-active' : ''}`}
          onClick={() => setSubTab('engine')}
        >
          <Cpu size={11} />
          <span>决策模型 · FuguNano</span>
        </button>
      </div>

      {subTab === 'roles' ? (
        <>
          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">角色配队与单权威路由</span>
            <button
              type="button"
              className={`fd-btn-ghost fd-btn-xs${confirmReset ? ' is-danger' : ''}`}
              disabled={resetting}
              title={confirmReset ? '再点一次重置全部 5 个角色为自动路由' : '重置所有角色配队为自动'}
              onClick={handleResetRoles}
            >
              {resetting ? '重置中…' : confirmReset ? '确认重置？' : '重置自动'}
            </button>
          </div>

          <div className="fd-roles-list">
            {roles.map((r) => {
              const curAgent = bindings[r.id] || 'auto'
              const prof = profiles[r.id] || {}
              const modelSuggestions = snap.agentModels?.[curAgent] || []
              return (
                <div key={r.id} className="fd-role-card">
                  <div className="fd-role-label">{r.label}</div>
                  <div className="fd-role-grid">
                    <select
                      className="fd-select"
                      value={curAgent}
                      onChange={(e) => {
                        const nextAgent = e.target.value
                        onSavePolicy({
                          roleBindings: { ...bindings, [r.id]: nextAgent },
                          roleProfiles: { ...profiles, [r.id]: { ...prof, model: '' } }
                        })
                      }}
                    >
                      <option value="auto">自动选厂 (FuguNano × SystemOne)</option>
                      {roster.map((a: any) => (
                        <option key={a.id} value={a.id}>
                          {a.label} ({a.remainingPct ?? '?'}%)
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="fd-input fd-role-model mono"
                      list={`dl-role-model-${r.id}`}
                      placeholder={curAgent === 'auto' ? '模型：自动' : '模型：默认（可覆盖）'}
                      defaultValue={prof.model || ''}
                      key={`${r.id}-${curAgent}-${prof.model || ''}`}
                      onBlur={(e) => {
                        const nextModel = e.target.value.trim()
                        if (nextModel !== String(prof.model || '')) {
                          onSavePolicy({
                            roleProfiles: { ...profiles, [r.id]: { ...prof, model: nextModel } }
                          })
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') {
                          ;(e.target as HTMLInputElement).blur()
                        }
                      }}
                    />
                    <datalist id={`dl-role-model-${r.id}`}>
                      {modelSuggestions.map((m) => {
                        const id = typeof m === 'string' ? m : m.id
                        const label = typeof m === 'string' ? m : m.label || m.id
                        return <option key={id} value={id} label={label} />
                      })}
                    </datalist>
                    <select
                      className="fd-select"
                      value={prof.effort || 'auto'}
                      onChange={(e) =>
                        onSavePolicy({
                          roleProfiles: { ...profiles, [r.id]: { ...prof, effort: e.target.value } }
                        })
                      }
                    >
                      <option value="auto">思考: 自动</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                    <select
                      className="fd-select"
                      value={prof.context || 'auto'}
                      onChange={(e) =>
                        onSavePolicy({
                          roleProfiles: { ...profiles, [r.id]: { ...prof, context: e.target.value } }
                        })
                      }
                    >
                      <option value="auto">窗口: 默认</option>
                      <option value="compact">128K</option>
                      <option value="standard">256K</option>
                      <option value="large">500K</option>
                      <option value="max_1m">1M</option>
                    </select>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">多厂 CLI 能力与斜杠矩阵</span>
            <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={toggleCliMatrix}>
              <Terminal size={11} />
              <span>{cliOpen ? '收起矩阵' : '查看矩阵'}</span>
            </button>
          </div>

          {cliOpen && (
            <div className="fd-cli-matrix">
              {cliLoading ? (
                <div className="fd-rail-empty">正在读取多厂 CLI 能力矩阵…</div>
              ) : !cliMatrix?.vendors?.length ? (
                <div className="fd-rail-empty">暂无可用 CLI 能力数据。</div>
              ) : (
                cliMatrix.vendors.slice(0, 10).map((v: any) => {
                  const nativeCount = Array.isArray(v.nativeSlashCommands) ? v.nativeSlashCommands.length : 0
                  const emuCount = Array.isArray(v.promptEmulatedSlashCommands) ? v.promptEmulatedSlashCommands.length : 0
                  return (
                    <div key={v.agentId} className="fd-cli-row">
                      <div className="fd-cli-row-head">
                        <span className="mono">{v.agentId}</span>
                        <div className="fd-row-gap">
                          {!v.supportsHeadless && <span className="fd-chip-meta tone-warn">非静默</span>}
                          {v.supportsSubagents && <span className="fd-chip-meta tone-accent">子代理</span>}
                          {nativeCount > 0 && <span className="fd-chip-meta tone-ok">原生 {nativeCount}</span>}
                          {emuCount > 0 && <span className="fd-chip-meta">转译 {emuCount}</span>}
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">SystemOne 决策引擎</span>
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              disabled={probingModel}
              onClick={handleProbeDecision}
            >
              <RefreshCw size={11} className={probingModel ? 'fd-spin' : ''} />
              <span>{probingModel ? '探测中…' : '连通探测'}</span>
            </button>
          </div>

          <div className="fd-engine-card">
            <div className="fd-engine-head">
              <div className="fd-row-gap">
                <span className={`fd-live-dot ${isSystemOneActive ? 'tone-ok' : 'tone-accent'}`} />
                <strong className="fd-engine-name">
                  {activePreset === 'bandit'
                    ? 'Local Bandit (零延迟)'
                    : activePreset === 'lemon'
                      ? 'LemonDecider-4B (MPS)'
                      : 'Nemotron-3.5-8B (MPS)'}
                </strong>
              </div>
              {probeResult && (
                <span className={`fd-status-pill ${probeResult.ok ? 'tone-ok' : 'tone-warn'} mono tnum`}>
                  {probeResult.ok ? `在线 ${probeResult.latencyMs ?? 0}ms` : '已降级'}
                </span>
              )}
            </div>

            <div className="fd-engine-presets">
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'nemotron' ? ' is-active' : ''}`}
                onClick={() =>
                  onSavePolicy({
                    decisionBackend: 'local-http',
                    decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
                    decisionModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
                  })
                }
              >
                Nemotron-8B
              </button>
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'lemon' ? ' is-active' : ''}`}
                onClick={() =>
                  onSavePolicy({
                    decisionBackend: 'local-http',
                    decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
                    decisionModel: 'inclusionAI/LemonDecider-4B-preview'
                  })
                }
              >
                Lemon-4B
              </button>
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'bandit' ? ' is-active' : ''}`}
                onClick={() => onSavePolicy({ decisionBackend: 'local-bandit' })}
              >
                本地 Bandit
              </button>
            </div>

            <div className="fd-harness-list">
              {harnessGates.map((g) => {
                const curVal = curHarness[g.key]
                const modes = g.allowEnforce ? (['off', 'shadow', 'enforce'] as const) : (['off', 'shadow'] as const)
                return (
                  <div key={g.key} className="fd-harness-row">
                    <span className="fd-harness-label">{g.label}</span>
                    <div className="fd-harness-seg">
                      {modes.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`fd-harness-pill${
                            curVal === m ? (m === 'enforce' ? ' is-enforce' : m === 'shadow' ? ' is-active' : ' is-off') : ''
                          }`}
                          onClick={() => curVal !== m && onSavePolicy({ decisionHarness: { [g.key]: m } })}
                        >
                          {gateLabels[m]}
                        </button>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">OKF 三层知识引擎</span>
            <div className="fd-row-gap">
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(okfBusy)}
                title="编译 L1 语义 / L2 本体 / L3 物理 OKF v0.3 口径包并校验"
                onClick={handleCompileOkf}
              >
                <Layers size={11} className={okfBusy === 'compile' ? 'fd-spin' : ''} />
                <span>{okfBusy === 'compile' ? '编译中…' : '编译 OKF'}</span>
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(okfBusy) || !knowledgeStat?.okf?.exists}
                title="经 memfw okf import 送入候选审阅区（永不直写权威库）"
                onClick={handleStageOkf}
              >
                <BookOpen size={11} />
                <span>{okfBusy === 'stage' ? '送审中…' : '送审 memfw'}</span>
              </button>
            </div>
          </div>

          <div className="fd-okf-card">
            <div className="fd-engine-head">
              <span className="fd-subtle-meta mono">{activeProjectId}</span>
              <span
                className={`fd-status-pill ${
                  !knowledgeStat?.okf?.exists
                    ? 'tone-muted'
                    : knowledgeStat.okf.stale
                      ? 'tone-warn'
                      : 'tone-ok'
                }`}
              >
                {!knowledgeStat?.okf?.exists
                  ? '未编译'
                  : knowledgeStat.okf.stale
                    ? `陈旧 (${knowledgeStat.okf.staleCount})`
                    : `OKF v0.3 · ${knowledgeStat.okf.noteCount} 卡`}
              </span>
            </div>
            <div className="fd-toolchain-row">
              {[
                { label: 'OKF', ok: knowledgeStat?.okf?.toolchain?.vaultLint?.available },
                { label: 'markitdown', ok: knowledgeStat?.okf?.toolchain?.markitdown?.available },
                { label: 'memfw', ok: knowledgeStat?.okf?.toolchain?.memfw?.available },
                { label: 'promptfoo', ok: knowledgeStat?.okf?.toolchain?.promptfoo?.available }
              ].map((t) => (
                <span key={t.label} className={`fd-tool-chip${t.ok ? ' is-ok' : ''}`}>
                  <span className={`fd-live-dot ${t.ok ? 'tone-ok' : 'tone-muted'}`} />
                  <span>{t.label}</span>
                </span>
              ))}
              {knowledgeStat?.okf?.exists && (
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-xs"
                  style={{ marginLeft: 'auto' }}
                  disabled={Boolean(okfBusy)}
                  onClick={handleExportOkfGraph}
                >
                  {okfBusy === 'graph' ? '导出中…' : '3D 图谱'}
                </button>
              )}
            </div>
          </div>

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span
              className="fd-rail-section-title"
              title={`${exp.sampleCount || 0} 条路由经验样本 · ${knowledgeStat?.feedback?.total ?? 0} 条反馈回归用例`}
            >
              FuguNano ({exp.sampleCount || 0}·{knowledgeStat?.feedback?.total ?? 0}回)
            </span>
            <div className="fd-row-gap">
              <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={exportingDs} onClick={handleExportDataset}>
                <Download size={11} />
                <span>{exportingDs ? '导出中…' : '导出样本'}</span>
              </button>
              <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={distilling} onClick={handleDistill}>
                <Sparkles size={11} className={distilling ? 'fd-spin' : ''} />
                <span>{distilling ? '提炼中…' : '提炼规则'}</span>
              </button>
            </div>
          </div>

          <div className="fd-fusion-flow" title="FuguNano 经验账本与 SystemOne 决策模型协同闭环">
            <span className="fd-fusion-node">
              <Database size={10} />
              <span>FuguNano</span>
            </span>
            <ArrowRight size={10} className="fd-muted-icon" />
            <span className="fd-fusion-node">
              <Cpu size={10} />
              <span>SystemOne 融合</span>
            </span>
            <ArrowRight size={10} className="fd-muted-icon" />
            <span className="fd-fusion-node">
              <ShieldCheck size={10} />
              <span>memfw 规则</span>
            </span>
          </div>

          {rules.length === 0 ? (
            <div className="fd-rail-empty">暂无提炼规则。持续运行带跨厂审查的任务后，点击「提炼规则」沉淀高胜率配队。</div>
          ) : (
            <div className="fd-rules-list">
              {rules.slice(0, 6).map((rule: any) => {
                const isBusy = busyRuleId === rule.id
                const isConfirmReject = confirmRejectId === rule.id
                return (
                  <div key={rule.id} className="fd-rule-card">
                    <div className="fd-rule-head">
                      <span className="mono">{rule.role} → {rule.agentId}</span>
                      <span className={`fd-status-pill ${rule.status === 'trusted' ? 'tone-ok' : 'tone-accent'}`}>
                        {rule.status === 'trusted' ? 'Trusted' : 'Candidate'}
                      </span>
                    </div>
                    {rule.summary && <div className="fd-rule-sub">{rule.summary}</div>}
                    <div className="fd-job-actions">
                      {rule.status !== 'trusted' && (
                        <>
                          <button
                            type="button"
                            className="fd-btn-ghost fd-btn-xs"
                            disabled={Boolean(abBusyRuleId)}
                            title="用 Promptfoo 跑 Baseline vs Candidate 同类回归对照"
                            onClick={() => handleRunAbRegression(rule.id)}
                          >
                            <FlaskConical size={11} />
                            <span>{abBusyRuleId === rule.id ? '复验中…' : 'A/B 复验'}</span>
                          </button>
                          <button
                            type="button"
                            className="fd-btn-ghost fd-btn-xs"
                            disabled={Boolean(busyRuleId)}
                            onClick={() => handlePromote(rule.id)}
                          >
                            {isBusy ? '处理中…' : '晋升 + memfw'}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="fd-btn-ghost fd-btn-xs is-danger"
                        disabled={Boolean(busyRuleId)}
                        title={isConfirmReject ? '再点一次确认退役此规则' : '退役此编排规则'}
                        onClick={() => handleReject(rule.id)}
                      >
                        {isBusy ? '处理中…' : isConfirmReject ? '确认退役？' : '退役'}
                      </button>
                    </div>
                    {abReports[rule.id] && (
                      <div
                        className={`fd-ab-banner ${
                          abReports[rule.id].verdict === 'REGRESSION_BLOCKED'
                            ? 'tone-danger'
                            : abReports[rule.id].verdict === 'APPROVE'
                              ? 'tone-ok'
                              : 'tone-accent'
                        } mono tnum`}
                      >
                        <span>{abReports[rule.id].engine === 'promptfoo' ? 'Promptfoo' : 'A/B'}</span>
                        <span>
                          {abReports[rule.id].baseline?.accuracyRate ?? 0}% →{' '}
                          {abReports[rule.id].candidate?.accuracyRate ?? 0}%
                        </span>
                        <span>
                          +{abReports[rule.id].delta?.fixes ?? 0} / -{abReports[rule.id].delta?.regressions ?? 0}
                        </span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">EDD 评测与校准</span>
            <div className="fd-row-gap">
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(eddLoading)}
                title="运行 20 条黄金样本零 LLM 离线回归"
                onClick={() => runEddEval('offline')}
              >
                {eddLoading === 'offline' ? '回归中…' : '离线回归'}
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(eddLoading)}
                title="直连本机 SystemOne 模型实跑 20 条黄金评测"
                onClick={() => runEddEval('live')}
              >
                {eddLoading === 'live' ? '实测中…' : '实机评测'}
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(eddLoading)}
                title="审计当前工单 events.jsonl 中的真实 judge.* 样本"
                onClick={() => runEddEval('events')}
              >
                {eddLoading === 'events' ? '审计中…' : '工单审计'}
              </button>
            </div>
          </div>

          {eddReport ? (
            <div className="fd-edd-card">
              <div className="fd-edd-kpis">
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">已判/总计</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.decided ?? 0}/{eddReport.metrics?.total ?? 0}
                  </strong>
                </div>
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">准确率</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.accuracy != null ? `${Math.round(eddReport.metrics.accuracy * 100)}%` : '-'}
                  </strong>
                </div>
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">FPR / FNR</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.falsePositiveRate != null ? `${Math.round(eddReport.metrics.falsePositiveRate * 100)}%` : '-'} /{' '}
                    {eddReport.metrics?.falseNegativeRate != null ? `${Math.round(eddReport.metrics.falseNegativeRate * 100)}%` : '-'}
                  </strong>
                </div>
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">P50 / P95</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.p50LatencyMs ?? 0}/{eddReport.metrics?.p95LatencyMs ?? 0}ms
                  </strong>
                </div>
              </div>

              <div className="fd-edd-gates">
                {(['guard', 'supervision', 'grounding', 'memoryGate'] as const).map((g) => {
                  const labels: Record<string, string> = {
                    guard: '执行防护',
                    supervision: '语义监督',
                    grounding: '汇报核实',
                    memoryGate: '记忆准入'
                  }
                  const cal = eddReport.calibration?.[g]
                  const gm = eddReport.metrics?.perGate?.[g] || eddReport.metrics?.byGate?.[g]
                  const readiness = cal?.readiness || 'NEEDS_MORE_SAMPLES'
                  const tone =
                    readiness === 'READY' ? 'tone-ok' : readiness === 'NEEDS_TUNING' ? 'tone-warn' : 'tone-neutral'
                  const readyText =
                    readiness === 'READY' ? '可升拦截' : readiness === 'NEEDS_TUNING' ? '待调优' : '样本不足'
                  return (
                    <div key={g} className="fd-edd-row" title={cal?.reason || ''}>
                      <span className="fd-edd-gate-name">{labels[g]}</span>
                      <span className="fd-subtle-meta mono tnum">
                        {gm?.accuracy != null ? `${Math.round(gm.accuracy * 100)}%` : '-'}
                      </span>
                      <span className="fd-subtle-meta mono tnum">
                        {cal?.recommendedPass ?? '-'} / {cal?.recommendedFail ?? '-'}
                      </span>
                      <span className={`fd-status-pill ${tone}`}>{readyText}</span>
                    </div>
                  )
                })}
              </div>

              <div className="fd-edd-foot">
                <span className="fd-subtle-meta">
                  模式：{eddReport.mode === 'live' ? '实机 SystemOne' : eddReport.mode === 'events' ? '真实工单事件' : '离线黄金集'}
                </span>
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-xs"
                  disabled={applyingThresh}
                  title="将本次校准推荐阈值写入 routing-policy.json"
                  onClick={applyCalibratedThresholds}
                >
                  {applyingThresh ? '写入中…' : '应用校准阈值'}
                </button>
              </div>
            </div>
          ) : (
            <div className="fd-rail-empty">
              点击「离线回归」「实机评测」或「工单审计」，查看四门护栏准确率、P50/P95 延迟与校准就绪度。
            </div>
          )}
        </>
      )}
    </div>
  )
}

function FleetPanel({ snap, probing, onProbe }: { snap: SupervisorSnapshot; probing: boolean; onProbe: () => void }) {
  const hosts = snap.fleet?.hosts || []
  const onlineCount = hosts.filter((h) => h.online === true).length
  return (
    <div className="fd-rail-scroll">
      <div className="fd-rail-section-head">
        <span className="fd-rail-section-title">Homelab 机队 ({onlineCount}/{hosts.length})</span>
        <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={probing} onClick={onProbe}>
          <RefreshCw size={11} className={probing ? 'fd-spin' : ''} />
          <span>{probing ? '探测中…' : '探测'}</span>
        </button>
      </div>
      <div className="fd-fleet-list">
        {hosts.map((h) => (
          <div key={h.id} className={`fd-fleet-card${h.online === false ? ' is-offline' : ''}`}>
            <div className="fd-quota-head">
              <div className="fd-row-gap">
                <span className={`fd-live-dot ${h.online === true ? 'tone-ok' : h.online === false ? 'tone-danger' : 'tone-neutral'}`} />
                <span className="fd-quota-name">{h.id}</span>
                {h.supportsEgo && <span className="fd-chip-meta tone-accent">Ego</span>}
              </div>
              <span className={`fd-subtle-meta mono tnum${h.online === false ? ' tone-danger' : ''}`}>
                {h.isLocal ? '本机' : h.online === true ? `${h.ms ?? 0}ms` : h.online === false ? '离线' : '未测'}
              </span>
            </div>
            <div className="fd-fleet-sub">
              {h.label} · {h.os || 'host'}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export function RightRail(props: RightRailProps) {
  const { snap, tab, onTabChange, onClose } = props
  const runningCount = (snap.activeJobs || []).length
  const totalTasks = (snap.threadJobs || snap.activeJobs || []).length
  const readyCount = (snap.roster || []).filter((a: any) => a.available && !a.depleted).length
  const hostsCount = (snap.fleet?.hosts || []).length

  return (
    <aside className="fd-rail">
      <Tabs.Root value={tab} onValueChange={(v) => onTabChange(v as RailTab)} className="fd-rail-tabs-root">
        <div className="fd-rail-tabbar">
          <Tabs.List className="fd-rail-tablist">
            <Tabs.Trigger value="tasks" className="fd-rail-tab">
              {runningCount > 0 && <span className="fd-live-dot tone-warn is-pulse" />}
              <span>{runningCount > 0 ? `任务 ${runningCount}` : totalTasks > 0 ? `任务 (${totalTasks})` : '任务'}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="quota" className="fd-rail-tab">
              <span>额度 {readyCount}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="roles" className="fd-rail-tab">
              <span>配队</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="fleet" className="fd-rail-tab">
              <span>机队 {hostsCount}</span>
            </Tabs.Trigger>
          </Tabs.List>
          <button type="button" className="fd-rail-close" onClick={onClose} title="收起侧栏 (Esc)">
            <X size={14} />
          </button>
        </div>

        <Tabs.Content value="tasks" className="fd-rail-content">
          <TasksPanel
            snap={props.snap}
            selectedTaskKey={props.selectedTaskKey}
            onSelectTask={props.onSelectTask}
            inspectorTab={props.inspectorTab}
            onInspectorTabChange={props.onInspectorTabChange}
            stepDetails={props.stepDetails}
            livePills={props.livePills}
            onLoadStepDetail={props.onLoadStepDetail}
            onExtendJob={props.onExtendJob}
            onCancelJob={props.onCancelJob}
            onCancelAllJobs={props.onCancelAllJobs}
            onJumpToLogMatch={props.onJumpToLogMatch}
            onToast={props.onToast}
          />
        </Tabs.Content>
        <Tabs.Content value="quota" className="fd-rail-content">
          <QuotaPanel snap={props.snap} />
        </Tabs.Content>
        <Tabs.Content value="roles" className="fd-rail-content">
          <RolesPanel
            snap={props.snap}
            onSavePolicy={props.onSavePolicy}
            onDistillExperience={props.onDistillExperience}
            onPromoteRule={props.onPromoteRule}
            onRejectRule={props.onRejectRule}
            onToast={props.onToast}
          />
        </Tabs.Content>
        <Tabs.Content value="fleet" className="fd-rail-content">
          <FleetPanel snap={props.snap} probing={props.probingFleet} onProbe={props.onProbeFleet} />
        </Tabs.Content>
      </Tabs.Root>
    </aside>
  )
}
