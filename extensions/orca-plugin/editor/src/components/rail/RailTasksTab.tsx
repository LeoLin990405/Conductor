import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileCode2,
  Loader2,
  RefreshCw,
  Search,
  Square,
  Terminal,
  X,
  XCircle
} from 'lucide-react'
import { copyTextToClipboard, formatElapsed } from '../../../../ui-shared/ipc'
import { AgentBadge } from '../../../../ui-shared/VendorIcon'
import { modelDisplayName, parseModelIdentity } from '../../lib/model'
import { supervisorApi } from '../../lib/supervisorApi'
import { LivePillPatch, LogSearchMatch, StepDetailData, SupervisorSnapshot, ThreadJob } from '../../lib/types'
import { OrcaSessionPane } from './OrcaSessionPane'
import { RailLiveLogsTab } from './RailLiveLogsTab'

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

export interface RailTasksTabProps {
  snap: SupervisorSnapshot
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
  onJumpToLogMatch?: (match: LogSearchMatch) => void
  onToast: (msg: string) => void
}

export function RailTasksTab({
  snap,
  selectedTaskKey,
  onSelectTask,
  inspectorTab,
  onInspectorTabChange,
  stepDetails,
  livePills,
  onLoadStepDetail,
  onCancelJob,
  onCancelAllJobs,
  onJumpToLogMatch,
  onToast
}: RailTasksTabProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [searchScope, setSearchScope] = useState<'thread' | 'all'>('thread')
  const [searchingLogs, setSearchingLogs] = useState(false)
  const [showOrcaPane, setShowOrcaPane] = useState(false)
  const [logSearchRes, setLogSearchRes] = useState<{ query: string; matches: LogSearchMatch[]; scannedSteps: number } | null>(null)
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
  const selectedOrcaSessionId = selectedJob?.orcaSessionId || detail?.orcaSessionId || null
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

  useEffect(() => {
    prevProgressTailRef.current = ''
    prevJobStatusRef.current = selectedJob?.status || null
    setShowOrcaPane(false)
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

  // Refresh immediately when progressTail changes while running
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

  // Final force refresh when transitioning from running -> settled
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

  const runLogSearch = async (overrideScope?: 'thread' | 'all') => {
    const q = searchQuery.trim()
    if (!q) {
      setLogSearchRes(null)
      return
    }
    const sc = overrideScope || searchScope
    setSearchingLogs(true)
    try {
      const res = await supervisorApi.searchLogs({
        query: q,
        threadId: snap.activeThread?.id || null,
        scope: sc,
        limit: 25
      })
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
                  {(j.changedFileCount || 0) > 0 && <span className="fd-chip-meta tnum">{j.changedFileCount} 改动</span>}
                </div>

                {isLive && j.progressTail && <div className="fd-job-tail mono">{j.progressTail.split('\n').at(-1)}</div>}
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
                    <span className="fd-model-provider">
                      {selectedJob.modelProvider || parseModelIdentity(selectedJob.modelUsed)?.provider}/
                    </span>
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
                  <span>
                    轨迹 ({mergedTraceEvents.length > 0 ? mergedTraceEvents.length : detail ? 0 : selectedJob.traceCount ?? 0})
                  </span>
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
                  <span>CLI</span>
                </button>
              </div>

              <div className="fd-row-gap">
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-xs"
                  title={isSelectedRunning ? '在 Orca 独立终端中实时 tail 查看 CLI 输出' : '在 Orca 独立终端中打开该任务日志'}
                  onClick={async () => {
                    const logPath = detail?.logPath || detail?.metaLogPath || null
                    const res = await supervisorApi.openWorkerCli({
                      worktreePath: snap.activeThread?.worktreePath || null,
                      logPath,
                      title: selectedJob.title || selectedJob.agentLabel || 'Worker CLI',
                      running: isSelectedRunning
                    })
                    onToast(res?.ok ? '已在 Orca 终端打开 CLI' : res?.error || '打开 CLI 终端失败')
                  }}
                >
                  <Terminal size={10} />
                  <span>终端</span>
                </button>
                {selectedOrcaSessionId && (
                  <button
                    type="button"
                    className={`fd-btn-ghost fd-btn-xs${showOrcaPane ? ' is-active' : ''}`}
                    title={`查看 Orca 原生会话执行记录（${selectedOrcaSessionId}）`}
                    onClick={() => setShowOrcaPane((v) => !v)}
                  >
                    <ExternalLink size={10} />
                    <span>Orca</span>
                  </button>
                )}
                {fullRawText && !showOrcaPane && (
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

          <div className={`fd-inspector-body${inspectorTab === 'raw' && !showOrcaPane ? ' is-raw-mode' : ''}`}>
            {showOrcaPane && selectedOrcaSessionId ? (
              <OrcaSessionPane orcaSessionId={selectedOrcaSessionId} onToast={onToast} />
            ) : !detailState || (detailState.loading && !detail && !fullRawText && mergedTraceEvents.length === 0) ? (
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
              <RailLiveLogsTab
                selKey={selKey}
                detail={detail}
                fullRawText={fullRawText}
                isSelectedRunning={isSelectedRunning}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
