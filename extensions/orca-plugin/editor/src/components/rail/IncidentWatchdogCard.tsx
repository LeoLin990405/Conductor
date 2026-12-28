import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { supervisorApi } from '../../lib/supervisorApi'

export interface IncidentWatchdogCardProps {
  refreshSignal?: number
  onToast?: (msg: string) => void
}

const SEVERITY_TONE: Record<string, string> = {
  critical: 'tone-danger',
  warn: 'tone-warn',
  info: 'tone-accent'
}

export function IncidentWatchdogCard({ refreshSignal = 0, onToast }: IncidentWatchdogCardProps) {
  const [status, setStatus] = useState<any>(null)
  const [busy, setBusy] = useState<null | 'dry' | 'live'>(null)
  const [note, setNote] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadStatus = useCallback(async () => {
    try {
      const res = await supervisorApi.getWatchdogStatus()
      if (mountedRef.current && res) setStatus(res)
    } catch {
      // fail-open when HomeLab OS Incident Bus is unreachable
    }
  }, [])

  useEffect(() => { void loadStatus() }, [loadStatus, refreshSignal])

  const triggerTick = async (dryRun: boolean) => {
    if (busy) return
    setBusy(dryRun ? 'dry' : 'live')
    setErr(null)
    setNote(null)
    try {
      const res = await supervisorApi.runWatchdogTick({ dryRun, agent: status?.agent })
      if (!mountedRef.current) return
      if (!res?.ok) {
        setErr(res?.error || res?.reason || '巡检失败')
      } else if (res.action === 'idle') {
        const msg = '当前无待处理 open 故障工单'
        setNote(msg)
        onToast?.(msg)
      } else if (res.action === 'blocked_by_guardrail') {
        const msg = `护栏拦截 (${res.guardCode}): ${res.reason || ''}`
        setNote(msg)
        onToast?.(msg)
      } else if (res.action === 'would_escalate') {
        const msg = `预演完成：将唤醒 ${res.agent} 只读诊断 ${res.incidentId}`
        setNote(msg)
        onToast?.(msg)
      } else if (res.action === 'escalated') {
        const msg = `已唤醒 ${res.agent} (plan) 诊断 ${res.incidentId}`
        setNote(msg)
        onToast?.(msg)
      } else {
        setNote(`结果: ${res.action}`)
      }
      await loadStatus()
    } catch (e: any) {
      if (mountedRef.current) setErr(e?.message || 'Watchdog RPC 异常')
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const activeTotal = Number(status?.summary?.activeTotal ?? status?.incidents?.length ?? 0)
  const wakesUsed = Number(status?.budget?.wakesUsed ?? 0)
  const dailyBudget = Number(status?.budget?.dailyBudget ?? status?.dailyBudget ?? 5)
  const stormPaused = Boolean(status?.stormPaused)
  const incidents = Array.isArray(status?.incidents) ? status.incidents.slice(0, 4) : []

  const badgeTone = stormPaused ? 'tone-danger' : activeTotal > 0 ? 'tone-warn' : status?.ok ? 'tone-ok' : 'tone-neutral'
  const badgeText = stormPaused ? '风暴熔断' : activeTotal > 0 ? `${activeTotal} 待处理` : status?.ok ? '值班中' : '待连接'

  return (
    <div className="fd-hl-card">
      <div className="fd-hl-card-head">
        <span className="fd-hl-card-title">
          <ShieldAlert size={11} />
          <span>Incident 值班</span>
          <span className="fd-hl-src-pill tone-neutral mono">plan</span>
        </span>
        <span className={`fd-hl-src-pill ${badgeTone}`}>{badgeText}</span>
      </div>

      <div className="fd-hl-mem-grid">
        <div className="fd-hl-mem-cell">
          <span className="fd-subtle-meta">今日唤醒预算</span>
          <strong className="fd-hl-mem-val mono tnum">{wakesUsed} / {dailyBudget}</strong>
        </div>
        <div className="fd-hl-mem-cell">
          <span className="fd-subtle-meta">默认诊断 Agent</span>
          <strong className="fd-hl-mem-val mono">{status?.agent || 'agy'}</strong>
        </div>
      </div>

      {incidents.length > 0 && (
        <div className="fd-hl-svc-list">
          {incidents.map((inc: any) => (
            <div key={inc.id} className="fd-hl-svc-row" title={inc.summary || inc.title || ''}>
              <span className="fd-hl-svc-name">
                <span className={`fd-live-dot ${SEVERITY_TONE[inc.severity] || 'tone-warn'}`} />
                <span className="mono">{inc.nodeId || 'fleet'}</span>
                <span className="fd-subtle-meta" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {inc.title || inc.id}
                </span>
              </span>
              <span className="fd-hl-svc-meta mono">{inc.status}</span>
            </div>
          ))}
        </div>
      )}

      <div className="fd-row-gap" style={{ marginTop: 4 }}>
        <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={Boolean(busy)} onClick={() => triggerTick(true)}>
          {busy === 'dry' ? '预演中…' : '预演巡检'}
        </button>
        <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={Boolean(busy) || stormPaused} onClick={() => triggerTick(false)}>
          {busy === 'live' ? '诊断中…' : '只读诊断唤醒'}
        </button>
      </div>

      {note && <div className="fd-hl-dryrun-box">{note}</div>}
      {err && <div className="fd-hl-dryrun-box is-err">{err}</div>}
    </div>
  )
}
