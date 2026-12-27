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
    <div className="fd-raw-log fd-cli-console">
      <div className="fd-cli-header">
        <div className="fd-live-log-status">
          <span className={`fd-live-dot ${isSelectedRunning ? 'tone-ok is-pulse' : 'tone-neutral'}`} />
          <span className="fd-cli-badge">{isSelectedRunning ? 'CLI · LIVE' : 'CLI · LOG'}</span>
          <span className="fd-cli-lines mono tnum">{allRawLines.length} 行</span>
        </div>
        {isSelectedRunning && (
          <button
            type="button"
            className={`fd-cli-follow-btn${autoFollow ? ' is-active' : ''}`}
            onClick={() => {
              const next = !autoFollow
              setAutoFollow(next)
              if (next) scrollLogToBottom()
            }}
            title={autoFollow ? '已开启自动滚底（向上滚动会自动暂停）' : '点击开启自动滚底'}
          >
            <span>跟随</span>
          </button>
        )}
      </div>
      {detail?.failoverNote && <div className="fd-memfw-rh-note">换厂容灾：{detail.failoverNote}</div>}
      {detail?.outputFilePath && <div className="fd-log-meta mono">产物：{detail.outputFilePath}</div>}
      {detail?.logPath && <div className="fd-log-meta mono">日志：{detail.logPath}</div>}
      {detail?.isLiveLog && detail?.metaLogPath && !detail?.logPath && (
        <div className="fd-log-meta mono">实时日志：{detail.metaLogPath}</div>
      )}
      {detail?.command && <pre className="fd-cmd-pre mono">$ {detail.command}</pre>}
      {allRawLines.length > 18 && (
        <div className="fd-cli-filter-wrap">
          <Search size={11} className="fd-cli-muted" />
          <input
            type="text"
            className="fd-cli-filter-input"
            placeholder={`筛选 CLI 输出行（共 ${allRawLines.length} 行）…`}
            value={rawLineFilter}
            onChange={(e) => setRawLineFilter(e.target.value)}
          />
          {qf && (
            <span className="fd-cli-lines mono tnum">
              {hitCount}/{allRawLines.length}
            </span>
          )}
          {rawLineFilter && (
            <button
              type="button"
              className="fd-cli-clear"
              onClick={() => setRawLineFilter('')}
              title="清空行筛选"
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}
      <div className="fd-raw-log-viewport">
        <pre ref={logPreRef} className="fd-out-pre fd-cli-screen mono" onScroll={handleLogScroll}>
          {shownRawText ||
            (qf
              ? `CLI 输出中无包含 “${rawLineFilter.trim()}” 的行`
              : isSelectedRunning
                ? 'CLI 已静默启动，正在等待输出流…'
                : '暂无 CLI 输出内容')}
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
