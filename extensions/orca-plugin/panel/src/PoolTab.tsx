import React from 'react'
import { Cpu, RefreshCw, Server, Sparkles } from 'lucide-react'
import { formatResetShort } from '../../ui-shared/ipc'
import { VendorIcon } from '../../ui-shared/VendorIcon'
import { formatDecisionEngineLabel } from './panelHelpers'

interface PoolTabProps {
  policy: any
  exp: any
  craqContext: any
  roster: any[]
  readyCount: number
  infraCooldowns: Record<string, any>
  hosts: any[]
  onlineHosts: number
  probingFleet: boolean
  onProbeFleet: () => void
}

export function PoolTab({
  policy,
  exp,
  craqContext,
  roster,
  readyCount,
  infraCooldowns,
  hosts,
  onlineHosts,
  probingFleet,
  onProbeFleet
}: PoolTabProps) {
  const facts: any[] = craqContext?.facts || []
  const committedFacts = facts.filter((f) => f.state === 'committed').length
  const dirtyFacts = facts.filter((f) => f.state === 'dirty').length

  return (
    <div className="sp-scroll">
      <section className="sp-sec">
        <div className="sp-sec-head">
          <span className="sp-sec-title">
            <Sparkles size={12} /> FuguNano × 决策模型
          </span>
          <span className="sp-ws-tag mono">{formatDecisionEngineLabel(policy)}</span>
        </div>
        <div className="sp-row-meta mono tnum">
          {exp.sampleCount || 0} Evidence · {exp.trustedCount || 0} Trusted · {exp.candidateCount || 0} 候选
        </div>
        {craqContext && (
          <div className="sp-row-meta mono tnum" style={{ marginTop: 4 }}>
            <span className="sp-tier-badge is-l1">L1</span>{' '}
            <span className="sp-craq-badge is-committed">committed {committedFacts}</span>{' '}
            <span className="sp-craq-badge is-dirty">dirty {dirtyFacts}</span>
          </div>
        )}
      </section>

      <section className="sp-sec sp-sec--div">
        <div className="sp-sec-head">
          <span className="sp-sec-title">
            <Cpu size={12} /> 额度池 ({readyCount}/{roster.length})
          </span>
          <span className="sp-meta-txt mono">已用≥{policy.quotaHardStopPct ?? 95}%熔断</span>
        </div>
        <div className="sp-list">
          {[...roster]
            .sort((a: any, b: any) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
            .map((a: any) => {
              const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
              const wins: any[] = Array.isArray(a.quotaWindows) ? a.quotaWindows : []
              const cd = infraCooldowns?.[String(a.id || '').toLowerCase()]
              const cdMins = cd ? Math.max(1, Math.ceil(Number(cd.remainingSec || 60) / 60)) : 0
              const tone = a.depleted ? 'danger' : cd || (rem !== null && rem <= 20) ? 'warn' : 'ok'
              return (
                <div key={a.id} className="sp-quota-card">
                  <div className="sp-row-top">
                    <VendorIcon agentId={a.id} vendor={a.vendor} size={13} />
                    <span className="sp-row-title">{a.label}</span>
                    {cd && (
                      <span className="sp-chip tone-warn" title={cd.reason || `剩余冷却约 ${cdMins}m`}>
                        冷却 {cdMins}m
                      </span>
                    )}
                    <span className={`sp-qpct tone-${tone} mono tnum`}>
                      {rem !== null ? `${rem}%` : '可用'}
                    </span>
                  </div>
                  {cd && (
                    <div className="sp-quota-cd-note" title={cd.reason || undefined}>
                      近10分故障 {cd.count} 次 · 派发降权{cd.reason ? ` · ${cd.reason}` : ''}
                    </div>
                  )}
                  {wins.length > 0 ? (
                    <div className="sp-qwins">
                      {wins.slice(0, 4).map((w: any, i: number) => {
                        const p = Math.max(0, Math.min(100, Number(w.remainingPct ?? 0)))
                        const wt = p <= 10 ? 'danger' : p <= 25 ? 'warn' : 'ok'
                        return (
                          <div key={i} className="sp-qwin-row">
                            <span className="sp-qwin-lbl">{w.label}</span>
                            <div className="sp-bar">
                              <div className={`sp-bar-fill tone-${wt}`} style={{ width: `${p}%` }} />
                            </div>
                            <span className="sp-qwin-val mono tnum">{p}%</span>
                            <span className="sp-qwin-rst">{formatResetShort(w.resetsAt)}</span>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    rem !== null && (
                      <div className="sp-bar">
                        <div className={`sp-bar-fill tone-${tone}`} style={{ width: `${Math.max(0, Math.min(100, rem))}%` }} />
                      </div>
                    )
                  )}
                </div>
              )
            })}
        </div>
      </section>

      <section className="sp-sec sp-sec--div">
        <div className="sp-sec-head">
          <span className="sp-sec-title">
            <Server size={12} /> 机队节点 ({onlineHosts}/{hosts.length})
          </span>
          <button type="button" className="sp-link" disabled={probingFleet} onClick={onProbeFleet}>
            <RefreshCw size={11} className={probingFleet ? 'fd-spin' : ''} />
            {probingFleet ? '巡检中…' : '巡检'}
          </button>
        </div>
        <div className="sp-host-grid">
          {hosts.map((h: any) => (
            <div key={h.id} className="sp-host-chip" title={h.role || h.label}>
              <span className={`fd-live-dot ${h.online === true ? 'tone-ok' : h.online === false ? 'tone-danger' : 'tone-neutral'}`} />
              <span className="mono">{h.id}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
