import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, Search, X } from 'lucide-react'
import { StepDetailData } from '../../lib/types'

export interface RailLiveLogsTabProps {
  selKey: string | null
  detail: StepDetailData | null
  fullRawText: string
  isSelectedRunning: boolean
}

export function RailLiveLogsTab({ selKey, detail, fullRawText, isSelectedRunning }: RailLiveLogsTabProps) {
  const [rawLineFilter, setRawLineFilter] = useState('')
  const [autoFollow, setAutoFollow] = useState(true)
  const logPreRef = useRef<HTMLPreElement | null>(null)
  const programmaticScrollRef = useRef(false)

  const allRawLines = useMemo(() => (fullRawText ? fullRawText.split('\n') : []), [fullRawText])
  const qf = rawLineFilter.trim().toLowerCase()
  const shownRawText = useMemo(
    () => (qf ? allRawLines.filter((l) => l.toLowerCase().includes(qf)).join('\n') : fullRawText),
    [allRawLines, fullRawText, qf]
  )

  useEffect(() => {
    setRawLineFilter('')
    setAutoFollow(true)
  }, [selKey])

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
    if (!autoFollow) return
    scrollLogToBottom()
  }, [shownRawText, autoFollow, selKey])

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

  const hitCount = qf ? (shownRawText ? shownRawText.split('\n').length : 0) : allRawLines.length

  return (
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
      {detail?.failoverNote && <div className="fd-memfw-rh-note">换厂容灾：{detail.failoverNote}</div>}
      {detail?.outputFilePath && <div className="fd-log-meta mono">自动落盘：{detail.outputFilePath}</div>}
      {detail?.logPath && <div className="fd-log-meta mono">日志文件：{detail.logPath}</div>}
      {detail?.isLiveLog && detail?.metaLogPath && !detail?.logPath && (
        <div className="fd-log-meta mono">实时日志：{detail.metaLogPath}</div>
      )}
      {detail?.command && <pre className="fd-cmd-pre mono">$ {detail.command}</pre>}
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
        <pre ref={logPreRef} className="fd-out-pre mono" onScroll={handleLogScroll}>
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
    </div>
  )
}
