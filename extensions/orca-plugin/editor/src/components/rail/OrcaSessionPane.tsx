import React, { useCallback, useEffect, useState } from 'react'
import { Copy, ExternalLink, RefreshCw } from 'lucide-react'
import { copyTextToClipboard } from '../../../../ui-shared/ipc'
import { supervisorApi } from '../../lib/supervisorApi'

interface OrcaSessionEntry {
  kind?: string
  role?: string
  text?: string
  [k: string]: any
}

interface OrcaSessionState {
  loading: boolean
  error: string | null
  kind?: string
  agent?: string
  state?: string
  title?: string
  entries: OrcaSessionEntry[]
  limited?: boolean
  lastAssistantMessage?: string
  terminalId?: string | null
  canFocusTerminal?: boolean
}

export function OrcaSessionPane({
  orcaSessionId,
  onToast
}: {
  orcaSessionId: string
  onToast: (msg: string) => void
}) {
  const [data, setData] = useState<OrcaSessionState>({ loading: true, error: null, entries: [] })

  const load = useCallback(async () => {
    setData((prev) => ({ ...prev, loading: true, error: null }))
    try {
      const res = await supervisorApi.readOrcaSession({ orcaSessionId, limit: 24 })
      if (!res?.ok) {
        setData({ loading: false, error: res?.error || '无法读取 Orca 会话', entries: [] })
        return
      }
      setData({
        loading: false,
        error: null,
        kind: res.kind,
        agent: res.agent,
        state: res.state,
        title: res.title,
        entries: Array.isArray(res.entries) ? res.entries : [],
        limited: Boolean(res.limited),
        lastAssistantMessage: res.lastAssistantMessage || '',
        terminalId: res.terminalId || null,
        canFocusTerminal: Boolean(res.canFocusTerminal)
      })
    } catch (err: any) {
      setData({ loading: false, error: String(err?.message || err), entries: [] })
    }
  }, [orcaSessionId])

  useEffect(() => {
    load()
  }, [load])

  return (
    <div className="fd-orca-pane">
      <div className="fd-orca-meta-bar">
        <div className="fd-orca-meta-chips">
          {data.agent && <span className="fd-chip-meta mono">{data.agent}</span>}
          {data.kind && <span className="fd-chip-meta">{data.kind === 'terminal' ? '终端' : 'Chat'}</span>}
          {data.state && (
            <span className={`fd-chip-meta${data.state === 'working' ? ' tone-warn' : data.state === 'done' ? ' tone-ok' : ''}`}>
              {data.state}
            </span>
          )}
        </div>
        <div className="fd-row-gap">
          {data.canFocusTerminal && data.terminalId && (
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              onClick={async () => {
                const res = await supervisorApi.focusOrcaTerminal(data.terminalId!)
                onToast(res?.ok ? '已切到 Orca 终端标签页' : res?.error || '切换失败')
              }}
            >
              <ExternalLink size={10} />
              <span>切到终端</span>
            </button>
          )}
          <button
            type="button"
            className="fd-icon-btn"
            title={`复制会话 ID：${orcaSessionId}`}
            onClick={async () => {
              const ok = await copyTextToClipboard(orcaSessionId)
              onToast(ok ? '已复制 Orca 会话 ID' : '复制失败')
            }}
          >
            <Copy size={11} />
          </button>
          <button type="button" className="fd-icon-btn" title="刷新 Orca 原生会话" onClick={load}>
            <RefreshCw size={11} className={data.loading ? 'fd-spin' : ''} />
          </button>
        </div>
      </div>

      {data.kind !== 'terminal' && (
        <div className="fd-orca-note">
          Orca 暂未开放 Chat 标签页跳转 API，此处直接实时读取原生会话记录。
        </div>
      )}

      {data.loading && data.entries.length === 0 ? (
        <div className="fd-inspector-empty">正在读取 Orca 原生会话…</div>
      ) : data.error ? (
        <div className="fd-err-banner">{data.error}</div>
      ) : data.entries.length > 0 ? (
        <div className="fd-orca-entries">
          {data.entries.map((entry, idx) => {
            const roleLabel = entry.role === 'user' ? '指令' : entry.role === 'assistant' ? '回复' : entry.kind || '记录'
            const text = typeof entry.text === 'string' ? entry.text : JSON.stringify(entry, null, 2)
            return (
              <div key={idx} className={`fd-orca-entry is-${entry.role || entry.kind || 'info'}`}>
                <span className="fd-orca-role">{roleLabel}</span>
                <pre className="fd-orca-text mono">{text}</pre>
              </div>
            )
          })}
        </div>
      ) : data.lastAssistantMessage ? (
        <div className="fd-orca-entries">
          <div className="fd-orca-entry is-assistant">
            <span className="fd-orca-role">最新回复</span>
            <pre className="fd-orca-text mono">{data.lastAssistantMessage}</pre>
          </div>
        </div>
      ) : (
        <div className="fd-inspector-empty">该 Orca 会话暂无可读消息。</div>
      )}
    </div>
  )
}
